const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const path = require('path');

const app = express();
const PORT = 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const pool = mysql.createPool({
    host: 'localhost',
    user: 'root',
    password: '123456',   // 如果您的 MySQL 密码不是 123456，请改成您设的密码
    database: 'hypertension_db',
    waitForConnections: true,
    connectionLimit: 10
});

// 统计接口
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

// 待办事项
app.get('/api/tasks', async (req, res) => {
    try {
        const [tasks] = await pool.query(
            `SELECT t.id, t.scheduled_time, p.name as patient, t.task_type, t.priority 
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

// 完成任务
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
                [task.patient_id, `依从性评估得分：${extraData.score || 0}，备注：${extraData.notes || ''}`]
            );
        }
        await connection.query(`UPDATE tasks SET status = '已完成' WHERE id = ?`, [taskId]);
        await connection.commit();
        res.json({ success: true });
    } catch (err) {
        await connection.rollback();
        res.status(500).json({ error: err.message });
    } finally {
        connection.release();
    }
});

// 血压持续偏高Top5
app.get('/api/patients/top-uncontrolled', async (req, res) => {
    try {
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
        const [rows] = await pool.query(
            `SELECT p.name, AVG(bp.systolic) as avg_sys, AVG(bp.diastolic) as avg_dia
             FROM patients p JOIN blood_pressures bp ON p.id = bp.patient_id
             WHERE bp.measured_at > ?
             GROUP BY p.id ORDER BY avg_sys DESC LIMIT 5`,
            [sevenDaysAgo]
        );
        const top5 = rows.map(r => ({ name: r.name, bp: `${Math.round(r.avg_sys)}/${Math.round(r.avg_dia)} mmHg` }));
        res.json(top5);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 趋势预警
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

// 新增患者
app.post('/api/patients', async (req, res) => {
    const { name, phone, gender, birthDate, diagnosisDate } = req.body;
    if (!name) return res.status(400).json({ error: '姓名必填' });
    try {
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

// 录入血压
app.post('/api/blood-pressure', async (req, res) => {
    const { patientId, systolic, diastolic, measuredAt } = req.body;
    console.log('收到血压录入请求:', { patientId, systolic, diastolic, measuredAt });
    
    if (!patientId || !systolic || !diastolic) {
        return res.status(400).json({ error: '缺少参数' });
    }
    
    try {
        // 将 ISO 时间字符串转换为 MySQL DATETIME 格式 (YYYY-MM-DD HH:MM:SS)
        let insertTime;
        if (measuredAt) {
            const date = new Date(measuredAt);
            insertTime = date.toISOString().slice(0, 19).replace('T', ' ');
        } else {
            insertTime = new Date().toISOString().slice(0, 19).replace('T', ' ');
        }
        
        const [result] = await pool.query(
            `INSERT INTO blood_pressures (patient_id, systolic, diastolic, measured_at) VALUES (?, ?, ?, ?)`,
            [patientId, systolic, diastolic, insertTime]
        );
        console.log('血压插入成功，ID:', result.insertId);
        res.json({ success: true });
    } catch (err) {
        console.error('血压录入失败，错误详情:', err);
        res.status(500).json({ error: err.message });
    }
});// 系统消息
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
// ========== 新增：随访计划、干预方案库、患者随访接口 ==========
// ========== 随访计划相关 ==========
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

// ========== 干预方案库相关 ==========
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

// ========== 患者随访记录 ==========
app.get('/api/followups/:patientId', async (req, res) => {
    const { patientId } = req.params;
    try {
        const [records] = await pool.query(
            `SELECT id, content, created_at FROM interventions WHERE patient_id = ? ORDER BY created_at DESC`,
            [patientId]
        );
        res.json(records);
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

app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));