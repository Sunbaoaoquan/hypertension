const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const schedule = require('node-schedule');

const app = express();
const PORT = 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const pool = mysql.createPool({
    host: 'localhost',
    user: 'root',
    password: '123456',   // 请修改为您的 MySQL 密码
    database: 'hypertension_db',
    waitForConnections: true,
    connectionLimit: 10
});

// ========== 统计接口 ==========
app.get('/api/stats', async (req, res) => {
    try {
        const [[{ followupToday }]] = await pool.query(
            `SELECT COUNT(*) as followupToday FROM tasks 
             WHERE task_type = '随访' AND status = '待处理' 
             AND DATE(scheduled_time) = CURDATE()`
        );
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
        const [[{ uncontrolledCount }]] = await pool.query(
            `SELECT COUNT(DISTINCT patient_id) as uncontrolledCount FROM blood_pressures 
             WHERE measured_at > ? AND is_abnormal = 1`,
            [sevenDaysAgo]
        );
        const [[{ notMeasuredCount }]] = await pool.query(
            `SELECT COUNT(*) as notMeasuredCount FROM patients p
             WHERE (SELECT MAX(measured_at) FROM blood_pressures WHERE patient_id = p.id) < ? 
                OR NOT EXISTS (SELECT 1 FROM blood_pressures WHERE patient_id = p.id)`,
            [sevenDaysAgo]
        );
        const [[{ needIntervention }]] = await pool.query(
            `SELECT COUNT(DISTINCT patient_id) as needIntervention FROM tasks 
             WHERE task_type = '血压未达标提醒' AND status = '待处理'`
        );
        const [[{ newToday }]] = await pool.query(
            `SELECT COUNT(*) as newToday FROM patients WHERE DATE(created_at) = CURDATE()`
        );
        res.json({ followupToday, uncontrolledCount, notMeasuredCount, needIntervention, newToday });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 待办事项 ==========
app.get('/api/tasks', async (req, res) => {
    try {
        const [tasks] = await pool.query(
            `SELECT t.id, t.scheduled_time, p.name as patient, t.patient_id, t.task_type, t.priority 
             FROM tasks t JOIN patients p ON t.patient_id = p.id
             WHERE t.status = '待处理'
             ORDER BY FIELD(t.priority, '高', '中', '低'), t.scheduled_time`
        );
        const formatted = tasks.map(t => ({
            ...t,
            scheduled_time: t.scheduled_time.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
        }));
        res.json(formatted);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 完成任务（包含重复间隔高级逻辑） ==========
app.post('/api/tasks/:taskId/complete', async (req, res) => {
    const { taskId } = req.params;
    const { extraData } = req.body;
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const [taskRows] = await connection.query(`SELECT * FROM tasks WHERE id = ?`, [taskId]);
        if (taskRows.length === 0) throw new Error('任务不存在');
        const task = taskRows[0];
        
        if (task.task_type === '随访' && extraData) {
            if (extraData.systolic && extraData.diastolic) {
                await connection.query(
                    `INSERT INTO blood_pressures (patient_id, systolic, diastolic, measured_at) VALUES (?, ?, ?, NOW())`,
                    [task.patient_id, extraData.systolic, extraData.diastolic]
                );
            }
            if (extraData.notes) {
                await connection.query(
                    `INSERT INTO interventions (patient_id, nurse_id, content) VALUES (?, 1, ?)`,
                    [task.patient_id, `随访记录：${extraData.notes}`]
                );
            }
        } else if (task.task_type === '血压未达标提醒' && extraData) {
            await connection.query(
                `INSERT INTO interventions (patient_id, nurse_id, content) VALUES (?, 1, ?)`,
                [task.patient_id, `干预措施：${extraData.intervention || '已处理提醒'}`]
            );
      } else if (task.task_type === '依从性评估' && extraData) {
    await connection.query(
        `INSERT INTO interventions (patient_id, nurse_id, content) VALUES (?, 1, ?)`,
        [task.patient_id, `依从性评估：${extraData.details}`]
    );
}
        
        await connection.query(`UPDATE tasks SET status = '已完成' WHERE id = ?`, [taskId]);
        
        // ========== 重复间隔逻辑：生成下一次随访任务 ==========
        if (task.task_type === '随访') {
            const [repeatPlans] = await connection.query(
                `SELECT * FROM followup_plans 
                 WHERE patient_id = ? AND status = 'active' AND repeat_interval IS NOT NULL AND repeat_interval > 0`,
                [task.patient_id]
            );
            for (const plan of repeatPlans) {
                const [lastTaskRows] = await connection.query(
                    `SELECT scheduled_time FROM tasks 
                     WHERE patient_id = ? AND task_type = '随访' AND status = '已完成'
                     ORDER BY scheduled_time DESC LIMIT 1`,
                    [task.patient_id]
                );
                let nextDate = null;
                if (lastTaskRows.length > 0) {
                    const lastDate = new Date(lastTaskRows[0].scheduled_time);
                    nextDate = new Date(lastDate);
                    nextDate.setDate(lastDate.getDate() + plan.repeat_interval);
                } else {
                    const [patientRow] = await connection.query(
                        `SELECT diagnosis_date FROM patients WHERE id = ?`,
                        [task.patient_id]
                    );
                    if (patientRow.length && patientRow[0].diagnosis_date) {
                        const baseDate = new Date(patientRow[0].diagnosis_date);
                        nextDate = new Date(baseDate);
                        nextDate.setDate(baseDate.getDate() + plan.scheduled_days + plan.repeat_interval);
                    }
                }
                if (nextDate) {
                    nextDate.setHours(9, 0, 0, 0);
                    const [existing] = await connection.query(
                        `SELECT id FROM tasks 
                         WHERE patient_id = ? AND task_type = '随访' 
                         AND DATE(scheduled_time) = ?`,
                        [task.patient_id, nextDate.toISOString().slice(0, 10)]
                    );
                    if (existing.length === 0) {
                        await connection.query(
                            `INSERT INTO tasks (patient_id, task_type, scheduled_time, priority, status)
                             VALUES (?, '随访', ?, '中', '待处理')`,
                            [task.patient_id, nextDate]
                        );
                        console.log(`自动生成下一次随访任务，患者ID: ${task.patient_id}，日期: ${nextDate.toISOString().slice(0,10)}`);
                    }
                }
            }
        }
        
        await connection.commit();
        res.json({ success: true });
    } catch (err) {
        await connection.rollback();
        console.error('完成任务失败:', err);
        res.status(500).json({ error: err.message });
    } finally {
        connection.release();
    }
});

// ========== 血压持续偏高Top5 ==========
app.get('/api/patients/top-uncontrolled', async (req, res) => {
    try {
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
        const [rows] = await pool.query(
            `SELECT p.id, p.name, AVG(bp.systolic) as avg_sys, AVG(bp.diastolic) as avg_dia
             FROM patients p JOIN blood_pressures bp ON p.id = bp.patient_id
             WHERE bp.measured_at > ?
             GROUP BY p.id ORDER BY avg_sys DESC LIMIT 5`,
            [sevenDaysAgo]
        );
        const top5 = rows.map(r => ({ id: r.id, name: r.name, bp: `${Math.round(r.avg_sys)}/${Math.round(r.avg_dia)} mmHg` }));
        res.json(top5);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 趋势预警 ==========
app.get('/api/trend', async (req, res) => {
    try {
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        const [patients] = await pool.query(`SELECT DISTINCT patient_id FROM blood_pressures WHERE measured_at > ?`, [thirtyDaysAgo]);
        const total = patients.length;
        if (total === 0) return res.json({ controlledPercent:0, uncontrolledPercent:0, highRiskPercent:0, controlledCount:0, uncontrolledCount:0, highRiskCount:0 });
        let controlled=0, uncontrolled=0, highRisk=0;
        for (const p of patients) {
            const [last] = await pool.query(`SELECT systolic, diastolic FROM blood_pressures WHERE patient_id = ? ORDER BY measured_at DESC LIMIT 1`, [p.patient_id]);
            if (last.length) {
                const sys = last[0].systolic, dia = last[0].diastolic;
                if (sys < 140 && dia < 90) controlled++;
                else if (sys >= 160 || dia >= 100) highRisk++;
                else uncontrolled++;
            }
        }
        res.json({
            controlledPercent: Math.round(controlled/total*100),
            uncontrolledPercent: Math.round(uncontrolled/total*100),
            highRiskPercent: Math.round(highRisk/total*100),
            controlledCount: controlled,
            uncontrolledCount: uncontrolled,
            highRiskCount: highRisk,
            totalPatients: total
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 新增患者（带查重） ==========
app.post('/api/patients', async (req, res) => {
    const { name, phone, gender, birthDate, diagnosisDate } = req.body;
    if (!name) return res.status(400).json({ error: '姓名必填' });
    try {
        if (phone) {
            const [existing] = await pool.query(
                `SELECT id FROM patients WHERE name = ? AND phone = ?`,
                [name, phone]
            );
            if (existing.length > 0) {
                return res.status(400).json({ error: '该患者（姓名+电话）已存在，请勿重复添加' });
            }
        }
        const [result] = await pool.query(
            `INSERT INTO patients (name, phone, gender, birth_date, diagnosis_date, nurse_id, created_at) 
             VALUES (?, ?, ?, ?, ?, 1, NOW())`,
            [name, phone, gender, birthDate, diagnosisDate]
        );
        res.json({ id: result.insertId, success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 删除患者 ==========
app.delete('/api/patients/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const [rows] = await pool.query(`SELECT id FROM patients WHERE id = ?`, [id]);
        if (rows.length === 0) return res.status(404).json({ error: '患者不存在' });
        await pool.query(`DELETE FROM patients WHERE id = ?`, [id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 获取所有患者（患者管理页面用） ==========
app.get('/api/patients', async (req, res) => {
    try {
        const [rows] = await pool.query(`SELECT id, name, phone, gender, birth_date, diagnosis_date, created_at FROM patients ORDER BY id`);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 录入血压 ==========
app.post('/api/blood-pressure', async (req, res) => {
    const { patientId, systolic, diastolic, measuredAt } = req.body;
    if (!patientId || !systolic || !diastolic) return res.status(400).json({ error: '缺少参数' });
    try {
        let insertTime;
        if (measuredAt) {
            const date = new Date(measuredAt);
            insertTime = date.toISOString().slice(0, 19).replace('T', ' ');
        } else {
            insertTime = new Date().toISOString().slice(0, 19).replace('T', ' ');
        }
        await pool.query(
            `INSERT INTO blood_pressures (patient_id, systolic, diastolic, measured_at) VALUES (?, ?, ?, ?)`,
            [patientId, systolic, diastolic, insertTime]
        );
        res.json({ success: true });
    } catch (err) {
        console.error('血压录入失败:', err);
        res.status(500).json({ error: err.message });
    }
});

// ========== 系统消息 ==========
app.get('/api/messages', async (req, res) => {
    try {
        const [messages] = await pool.query(`SELECT content, created_at FROM messages ORDER BY created_at DESC LIMIT 5`);
        const formatted = messages.map(m => ({ content: m.content, time: timeAgo(m.created_at) }));
        res.json(formatted);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

function timeAgo(date) {
    const seconds = Math.floor((new Date() - new Date(date)) / 1000);
    if (seconds < 60) return `${seconds}秒前`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}分钟前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}小时前`;
    return `${Math.floor(hours / 24)}天前`;
}

// ========== 患者详情页接口 ==========
app.get('/api/patients/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const [rows] = await pool.query(
            `SELECT id, name, phone, gender, birth_date, diagnosis_date, created_at FROM patients WHERE id = ?`,
            [id]
        );
        if (rows.length === 0) return res.status(404).json({ error: '患者不存在' });
        res.json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/blood_pressures/:patientId', async (req, res) => {
    const { patientId } = req.params;
    try {
        const [rows] = await pool.query(
            `SELECT measured_at, systolic, diastolic FROM blood_pressures 
             WHERE patient_id = ? ORDER BY measured_at ASC`,
            [patientId]
        );
        const formatted = rows.map(row => ({
            date: row.measured_at.toISOString().slice(0, 10),
            systolic: row.systolic,
            diastolic: row.diastolic
        }));
        res.json(formatted);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/followups/:patientId', async (req, res) => {
    const { patientId } = req.params;
    try {
        const [rows] = await pool.query(
            `SELECT id, content, created_at FROM interventions 
             WHERE patient_id = ? ORDER BY created_at DESC`,
            [patientId]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/followups', async (req, res) => {
    const { patientId, content, nurseId = 1 } = req.body;
    if (!patientId || !content) return res.status(400).json({ error: '患者ID和内容必填' });
    try {
        const [result] = await pool.query(
            `INSERT INTO interventions (patient_id, nurse_id, content) VALUES (?, ?, ?)`,
            [patientId, nurseId, `随访记录：${content}`]
        );
        res.json({ id: result.insertId, success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 随访计划接口 ==========
app.get('/api/followup-plans/:patientId', async (req, res) => {
    const { patientId } = req.params;
    try {
        const [plans] = await pool.query(
            `SELECT * FROM followup_plans WHERE patient_id = ? ORDER BY scheduled_days`,
            [patientId]
        );
        res.json(plans);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/followup-plans', async (req, res) => {
    const { patientId, planName, followupType, scheduledDays, repeatInterval } = req.body;
    if (!patientId || !planName) return res.status(400).json({ error: '缺少参数' });
    try {
        const [result] = await pool.query(
            `INSERT INTO followup_plans (patient_id, plan_name, followup_type, scheduled_days, repeat_interval)
             VALUES (?, ?, ?, ?, ?)`,
            [patientId, planName, followupType, scheduledDays, repeatInterval || null]
        );
        res.json({ id: result.insertId, success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/followup-plans/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query(`DELETE FROM followup_plans WHERE id = ?`, [id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 干预方案库接口 ==========
app.get('/api/intervention-library', async (req, res) => {
    try {
        const [items] = await pool.query(`SELECT * FROM intervention_library ORDER BY category, id`);
        res.json(items);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/intervention-library', async (req, res) => {
    const { title, category, content } = req.body;
    if (!title || !content) return res.status(400).json({ error: '标题和内容必填' });
    try {
        const [result] = await pool.query(
            `INSERT INTO intervention_library (title, category, content) VALUES (?, ?, ?)`,
            [title, category, content]
        );
        res.json({ id: result.insertId, success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/intervention-library/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query(`DELETE FROM intervention_library WHERE id = ?`, [id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 扩展页面所需接口 ==========
app.get('/api/all-followup-plans', async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT fp.*, p.name as patient_name 
             FROM followup_plans fp
             JOIN patients p ON fp.patient_id = p.id
             ORDER BY fp.created_at DESC`
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/all-blood-pressures', async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT bp.*, p.name as patient_name 
             FROM blood_pressures bp
             JOIN patients p ON bp.patient_id = p.id
             ORDER BY bp.measured_at DESC
             LIMIT 100`
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/statistics/trend', async (req, res) => {
    try {
        const months = [];
        const now = new Date();
        for (let i = 5; i >= 0; i--) {
            months.push(new Date(now.getFullYear(), now.getMonth() - i, 1));
        }
        const result = [];
        for (const month of months) {
            const year = month.getFullYear();
            const monthNum = month.getMonth() + 1;
            const [rows] = await pool.query(
                `SELECT DISTINCT patient_id FROM blood_pressures WHERE YEAR(measured_at)=? AND MONTH(measured_at)=?`,
                [year, monthNum]
            );
            let controlled = 0;
            let total = rows.length;
            for (const row of rows) {
                const [last] = await pool.query(
                    `SELECT systolic, diastolic FROM blood_pressures WHERE patient_id=? AND YEAR(measured_at)=? AND MONTH(measured_at)=? ORDER BY measured_at DESC LIMIT 1`,
                    [row.patient_id, year, monthNum]
                );
                if (last.length) {
                    const sys = last[0].systolic;
                    const dia = last[0].diastolic;
                    if (sys < 140 && dia < 90) controlled++;
                }
            }
            const rate = total === 0 ? 0 : (controlled / total) * 100;
            result.push({ year, month: monthNum, monthLabel: `${year}-${monthNum}`, controlledRate: Math.round(rate) });
        }
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/statistics/patient-growth', async (req, res) => {
    try {
        const months = [];
        const now = new Date();
        for (let i = 5; i >= 0; i--) {
            months.push(new Date(now.getFullYear(), now.getMonth() - i, 1));
        }
        const result = [];
        for (const month of months) {
            const year = month.getFullYear();
            const monthNum = month.getMonth() + 1;
            const [rows] = await pool.query(
                `SELECT COUNT(*) as count FROM patients WHERE YEAR(created_at)=? AND MONTH(created_at)=?`,
                [year, monthNum]
            );
            result.push({ monthLabel: `${year}-${monthNum}`, newPatients: rows[0].count });
        }
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 自动生成待办任务（只生成一次性计划） ==========
async function generateFollowupTasks() {
    console.log('开始生成一次性随访待办任务...', new Date().toLocaleString());
    const connection = await pool.getConnection();
    try {
        const [plans] = await connection.query(
            `SELECT fp.*, p.diagnosis_date, p.id as patient_id 
             FROM followup_plans fp
             JOIN patients p ON fp.patient_id = p.id
             WHERE fp.status = 'active' AND (fp.repeat_interval IS NULL OR fp.repeat_interval = 0)`
        );
        if (plans.length === 0) {
            console.log('没有需要生成的一次性计划');
            return;
        }
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        let generatedCount = 0;
        for (const plan of plans) {
            if (!plan.diagnosis_date) continue;
            const targetDate = new Date(plan.diagnosis_date);
            targetDate.setDate(targetDate.getDate() + plan.scheduled_days);
            targetDate.setHours(0, 0, 0, 0);
            if (targetDate > today) continue;
            const [existing] = await connection.query(
                `SELECT id FROM tasks 
                 WHERE patient_id = ? AND task_type = '随访' 
                 AND DATE(scheduled_time) = ?`,
                [plan.patient_id, targetDate.toISOString().slice(0, 10)]
            );
            if (existing.length > 0) continue;
            const scheduledDateTime = new Date(targetDate);
            scheduledDateTime.setHours(9, 0, 0, 0);
            await connection.query(
                `INSERT INTO tasks (patient_id, task_type, scheduled_time, priority, status)
                 VALUES (?, '随访', ?, '中', '待处理')`,
                [plan.patient_id, scheduledDateTime]
            );
            generatedCount++;
            console.log(`为患者 ${plan.patient_id} 生成一次性随访任务，计划: ${plan.plan_name}，日期: ${targetDate.toISOString().slice(0,10)}`);
        }
        console.log(`一次性计划生成完成，共生成 ${generatedCount} 条`);
    } catch (err) {
        console.error('生成任务出错:', err);
    } finally {
        connection.release();
    }
}

// 每天凌晨2点执行一次
schedule.scheduleJob('0 2 * * *', function() {
    console.log('定时任务触发：生成随访待办');
    generateFollowupTasks();
});

// 手动触发生成
app.post('/api/generate-tasks', async (req, res) => {
    try {
        await generateFollowupTasks();
        res.json({ success: true, message: '手动生成完成' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== 启动服务器 ==========
app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));