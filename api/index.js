require('dotenv').config();

const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const app = express();

// ============================================================
// CORS
// ============================================================
const allowedOrigins = [
    'http://localhost:4200',
    'http://localhost:3000',
    'https://fact-electr.onrender.com',
    'https://front-factu-2.vercel.app',
    'https://back-fac-elect.vercel.app',
    'https://back-factu-2.vercel.app',
    process.env.FRONTEND_URL
].filter(Boolean);

app.use(cors({
    origin: function (origin, callback) {
        if (!origin) return callback(null, true);
        const isAllowed = allowedOrigins.includes(origin);
        const isVercel = origin.endsWith('.vercel.app');
        const isLocalhost = /^http:\/\/localhost(:\d+)?$/.test(origin);
        if (isAllowed || isVercel || isLocalhost) return callback(null, true);
        console.warn('Origen bloqueado por CORS:', origin);
        callback(new Error('Bloqueado por políticas de CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

app.options('/*splat', cors());
app.use(express.json());

// ============================================================
// CONEXIONES
// ============================================================
const commonDbOptions = {
    host: process.env.DB_HOST || 'gateway01.us-east-1.prod.aws.tidbcloud.com',
    port: process.env.DB_PORT || 4000,
    user: process.env.DB_USER || '2ZDrKTLDPGJvTXB.root',
    password: process.env.DB_PASSWORD || 'uR4F9z1aNJYgMajf',
    database: process.env.DB_NAME || 'test',
    ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    waitForConnections: true,
    connectionLimit: 3,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000
};

const db = process.env.DATABASE_URL
    ? mysql.createPool(process.env.DATABASE_URL)
    : mysql.createPool({ ...commonDbOptions, database: process.env.DB_NAME || 'test' });

const db2 = process.env.DATABASE_URL_2
    ? mysql.createPool(process.env.DATABASE_URL_2)
    : mysql.createPool({ ...commonDbOptions, database: process.env.DB_NAME_2 || 'test2' });

console.log('Pools TiDB (BD1 y BD2) inicializados');

// ============================================================
// HELPERS
// ============================================================

function parseId(idRef, contexto = 'id') {
    const n = Number(idRef);
    if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`id inválido en ${contexto}: ${JSON.stringify(idRef)}`);
    }
    return n;
}

function safe(v) {
    return v === undefined ? null : v;
}

/**
 * Actualiza la tabla principal y las sub-facturas (facturas2..facturas9).
 * Para las sub-facturas, primero verifica si existe una fila con ese id:
 *   - Si existe → UPDATE
 *   - Si no existe → INSERT
 * Esto evita duplicados cuando el id no es PK/UNIQUE o cuando el id
 * de la sub-factura no coincide con el de la factura principal.
 */
async function aplicarUpdates(conn, idRef, b) {
    const idNum = parseId(idRef, 'aplicarUpdates');

    // --- 1) UPDATE de la tabla principal ---
    const sqlPrincipal = `UPDATE facturas
         SET producto=?, cantidad=?, total=?, numero=?, dia=?, mes=?, anio=?,
             cliente=?, direc_tel=?, total_mayor=?
         WHERE id=?`;
    const paramsPrincipal = [
        safe(b.producto), safe(b.cantidad), safe(b.total), safe(b.numero),
        safe(b.dia), safe(b.mes), safe(b.anio), safe(b.cliente),
        safe(b.direc_tel), safe(b.total_mayor), idNum
    ];
    await conn.query(sqlPrincipal, paramsPrincipal);

    // --- 2) Bucle de tablas secundarias ---
    for (let i = 2; i <= 9; i++) {
        const tabla = `facturas${i}`;
        const producto  = b[`producto${i}`];
        const cantidad  = b[`cantidad${i}`];
        const total     = b[`total${i}`];
        const totalMay  = b[`total_mayor${i}`];

        const sinProducto = (producto == null || producto === '' || producto === '-');
        const sinCantidad = (cantidad == null || Number(cantidad) === 0);
        const sinTotal    = (total == null || Number(total) === 0);
        const sinTotalMay = (totalMay == null || Number(totalMay) === 0);

        // Borrar SOLO si todos los campos están vacíos
        if (sinProducto && sinCantidad && sinTotal && sinTotalMay) {
            await conn.query(`DELETE FROM ${tabla} WHERE id=?`, [idNum]);
            continue;
        }

        // Verificar si existe fila con ese id en la tabla
        const [existe] = await conn.query(
            `SELECT id FROM ${tabla} WHERE id=? LIMIT 1`,
            [idNum]
        );

        if (existe.length > 0) {
            // UPDATE
            const sql = `UPDATE ${tabla}
                         SET producto=?, cantidad=?, total=?, total_mayor=?
                         WHERE id=?`;
            const params = [safe(producto), safe(cantidad), safe(total), safe(totalMay), idNum];
            try {
                await conn.query(sql, params);
            } catch (e) {
                console.error(`FALLÓ UPDATE en ${tabla}:`, e.message);
                throw e;
            }
        } else {
            // INSERT
            const sql = `INSERT INTO ${tabla} (id, producto, cantidad, total, total_mayor)
                         VALUES (?, ?, ?, ?, ?)`;
            const params = [idNum, safe(producto), safe(cantidad), safe(total), safe(totalMay)];
            try {
                await conn.query(sql, params);
            } catch (e) {
                console.error(`FALLÓ INSERT en ${tabla}:`, e.message);
                throw e;
            }
        }
    }
}

async function aplicarDelete(conn, idRef) {
    const idNum = parseId(idRef, 'aplicarDelete');
    const tablas = ['facturas2','facturas3','facturas4','facturas5',
                    'facturas6','facturas7','facturas8','facturas9'];
    for (const t of tablas) {
        await conn.query(`DELETE FROM ${t} WHERE id=?`, [idNum]);
    }
    await conn.query(`DELETE FROM facturas WHERE id=?`, [idNum]);
}

/**
 * Sincroniza una factura de una base a otra por numero.
 * Evita duplicados: si hay varias filas con el mismo numero,
 * actualiza la primera y no inserta nuevas.
 */
async function sincronizarPorNumero(connDestino, numero, b) {
    const [filas] = await connDestino.query(
        'SELECT id FROM facturas WHERE numero=? ORDER BY id ASC LIMIT 1',
        [numero]
    );
    if (filas.length === 0) {
        return { ok: false, motivo: 'Factura no encontrada en destino' };
    }
    await aplicarUpdates(connDestino, filas[0].id, b);
    return { ok: true, id: filas[0].id };
}

// ============================================================
// ENDPOINT DE VERSIÓN
// ============================================================
app.get('/api/version-debug', (req, res) => {
    res.json({
        version: 'v6-fix-fila2-duplicados-2025',
        timestamp: new Date().toISOString(),
        commit: process.env.VERCEL_GIT_COMMIT_SHA || 'local'
    });
});

// ============================================================
// POST /factura
// ============================================================
app.post('/factura', async (req, res) => {
    const b = req.body;
    let c1, c2;
    try {
        c1 = await db.getConnection();
        c2 = await db2.getConnection();
        await c1.beginTransaction();
        await c2.beginTransaction();

        const sqlPrincipal = `INSERT INTO facturas
            (producto, cantidad, total, numero, dia, mes, anio, cliente, direc_tel, total_mayor)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
        const v = [safe(b.producto), safe(b.cantidad), safe(b.total), safe(b.numero),
                   safe(b.dia), safe(b.mes), safe(b.anio), safe(b.cliente),
                   safe(b.direc_tel), safe(b.total_mayor)];

        const [r1] = await c1.query(sqlPrincipal, v);
        const [r2] = await c2.query(sqlPrincipal, v);
        const id1 = r1.insertId;
        const id2 = r2.insertId;

        for (let i = 2; i <= 9; i++) {
            const tabla = `facturas${i}`;
            const vals1 = [id1, safe(b[`producto${i}`]), safe(b[`cantidad${i}`]),
                           safe(b[`total${i}`]), safe(b[`total_mayor${i}`])];
            const vals2 = [id2, safe(b[`producto${i}`]), safe(b[`cantidad${i}`]),
                           safe(b[`total${i}`]), safe(b[`total_mayor${i}`])];
            await c1.query(`INSERT INTO ${tabla} (id, producto, cantidad, total, total_mayor) VALUES (?,?,?,?,?)`, vals1);
            await c2.query(`INSERT INTO ${tabla} (id, producto, cantidad, total, total_mayor) VALUES (?,?,?,?,?)`, vals2);
        }

        await c1.commit();
        await c2.commit();
        res.status(201).json({
            message: 'Factura guardada en BD1 y BD2',
            id_bd1: id1,
            id_bd2: id2
        });
    } catch (err) {
        if (c1) await c1.rollback().catch(()=>{});
        if (c2) await c2.rollback().catch(()=>{});
        console.error('Error POST /factura:', err);
        res.status(500).json({ message: 'Error al guardar', error: err.message });
    } finally {
        if (c1) c1.release();
        if (c2) c2.release();
    }
});

// ============================================================
// PUT /api/facturas/:id  (BD1 → sincroniza BD2 por numero)
// ============================================================
app.put('/api/facturas/:id', async (req, res) => {
    const { id } = req.params;
    const b = req.body;

    let c1, c2;
    let warningBd2 = null;

    try {
        c1 = await db.getConnection();
        await c1.beginTransaction();
        await aplicarUpdates(c1, id, b);
        await c1.commit();

        try {
            const idNum = parseId(id, 'PUT-bd2-lookup');
            const [f1] = await c1.query('SELECT numero FROM facturas WHERE id=?', [idNum]);
            if (f1.length > 0) {
                const numero = f1[0].numero;
                c2 = await db2.getConnection();
                await c2.beginTransaction();
                const r = await sincronizarPorNumero(c2, numero, b);
                if (r.ok) {
                    await c2.commit();
                } else {
                    await c2.rollback();
                    warningBd2 = r.motivo;
                }
            } else {
                warningBd2 = 'Factura no encontrada en BD1 (raro)';
            }
        } catch (errBd2) {
            console.error('PUT en BD2 falló (BD1 ya actualizada):', errBd2.message);
            if (c2) await c2.rollback().catch(()=>{});
            warningBd2 = 'BD2 no se pudo actualizar: ' + errBd2.message;
        }

        res.json({
            message: `Factura ${id} actualizada`,
            warning_bd2: warningBd2
        });
    } catch (err) {
        if (c1) await c1.rollback().catch(()=>{});
        console.error('Error PUT /api/facturas/:id:', err);
        res.status(500).json({ error: 'Error al actualizar', detalles: err.message });
    } finally {
        if (c1) c1.release();
        if (c2) c2.release();
    }
});

// ============================================================
// DELETE /api/facturas/:id → SOLO BD1
// ============================================================
app.delete('/api/facturas/:id', async (req, res) => {
    const idFactura = req.params.id;
    let c1;

    try {
        const idNum = parseId(idFactura, 'DELETE');

        c1 = await db.getConnection();
        const [f1] = await c1.query('SELECT numero FROM facturas WHERE id=?', [idNum]);
        if (f1.length === 0) {
            c1.release();
            c1 = null;
            return res.status(404).json({ message: 'La factura no fue encontrada en BD1' });
        }

        await c1.beginTransaction();
        await aplicarDelete(c1, idNum);
        await c1.commit();

        res.json({
            message: 'Factura eliminada solo de BD1 (BD2 intacta)',
            warning_bd2: null
        });
    } catch (err) {
        if (c1) await c1.rollback().catch(()=>{});
        console.error('Error DELETE /api/facturas/:id:', err);
        res.status(500).json({ error: 'Error interno al eliminar', detalles: err.message });
    } finally {
        if (c1) c1.release();
    }
});

// ============================================================
// GETs
// ============================================================
app.get('/api/facturas-suma-mes-total/:mes/:anio', async (req, res) => {
    const mes = parseInt(req.params.mes, 10);
    const anio = parseInt(req.params.anio, 10);
    if (isNaN(mes) || isNaN(anio)) return res.status(400).json({ error: 'mes y anio deben ser números' });
    try {
        const [principal] = await db.query(
            'SELECT COALESCE(SUM(total),0) AS suma, COUNT(*) AS total_facturas FROM facturas WHERE mes=? AND anio=?',
            [mes, anio]
        );
        let sumaSecundarios = 0;
        for (let i = 2; i <= 9; i++) {
            const [r] = await db.query(
                `SELECT COALESCE(SUM(f${i}.total),0) AS suma
                 FROM facturas f LEFT JOIN facturas${i} f${i} ON f${i}.id = f.id
                 WHERE f.mes=? AND f.anio=?`,
                [mes, anio]
            );
            sumaSecundarios += Number(r?.[0]?.suma) || 0;
        }
        const sumaPrincipal = Number(principal[0].suma);
        res.json({
            mes, anio,
            total_facturas: Number(principal[0].total_facturas),
            suma_principal: sumaPrincipal,
            suma_secundarios: sumaSecundarios,
            suma_total_mes: sumaPrincipal + sumaSecundarios
        });
    } catch (err) {
        console.error('Error suma mensual:', err);
        res.status(500).json({ error: 'Error interno', detalles: err.message });
    }
});

app.get('/api/facturas-count', async (req, res) => {
    try {
        const [rows] = await db.query('SELECT COUNT(*) AS total FROM facturas');
        res.json({ total: rows[0].total });
    } catch (err) {
        res.status(500).json({ message: 'Error en la base de datos', error: err.message, code: err.code });
    }
});

app.get('/api/facturas-count2', async (req, res) => {
    try {
        const [rows] = await db2.query('SELECT COUNT(*) AS total FROM facturas');
        res.json({ total: rows[0].total });
    } catch (err) {
        res.status(500).json({ error: 'Error interno del servidor', detalles: err.message });
    }
});

app.get('/api/facturas/:id', async (req, res) => {
    try {
        const idNum = parseId(req.params.id, 'GET /api/facturas/:id');
        const [rows] = await db.query('SELECT * FROM facturas WHERE id=?', [idNum]);
        if (rows.length === 0) return res.status(404).json({ message: 'Registro no encontrado' });
        res.json(rows[0]);
    } catch (err) {
        if (err.message.startsWith('id inválido')) {
            return res.status(400).json({ error: err.message });
        }
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

app.get('/api/facturas-count-fechas/:dia/:mes/:anio', async (req, res) => {
    const dia = parseInt(req.params.dia, 10);
    const mes = parseInt(req.params.mes, 10);
    const anio = parseInt(req.params.anio, 10);
    if (isNaN(dia) || isNaN(mes) || isNaN(anio)) {
        return res.status(400).json({ error: 'Los parámetros de fecha deben ser números enteros.' });
    }
    try {
        const [rows] = await db.query('SELECT COUNT(*) AS total FROM facturas WHERE dia=? AND mes=? AND anio=?', [dia, mes, anio]);
        res.json({ total: (rows && rows[0]) ? rows[0].total : 0 });
    } catch (err) {
        res.status(500).json({ error: 'Error interno del servidor', detalles: err.message });
    }
});

app.get('/api/facturas-fecha/:dia/:mes/:anio', async (req, res) => {
    const dia = parseInt(req.params.dia, 10);
    const mes = parseInt(req.params.mes, 10);
    const anio = parseInt(req.params.anio, 10);
    if (isNaN(dia) || isNaN(mes) || isNaN(anio)) return res.status(400).json({ error: 'Los parámetros de fecha deben ser números válidos.' });
    try {
        const [facturasPrincipales] = await db.query('SELECT * FROM facturas WHERE dia=? AND mes=? AND anio=?', [dia, mes, anio]);
        if (!facturasPrincipales || facturasPrincipales.length === 0) {
            return res.status(404).json({ message: 'No se encontraron facturas' });
        }
        const completas = await Promise.all(facturasPrincipales.map(async (f) => {
            f.detallesOpcionales = {};
            for (let i = 2; i <= 9; i++) {
                try {
                    const [rows] = await db.query(`SELECT * FROM facturas${i} WHERE id=?`, [f.id]);
                    f.detallesOpcionales[`factura${i}`] = rows[0] || null;
                } catch {
                    f.detallesOpcionales[`factura${i}`] = null;
                }
            }
            return f;
        }));
        res.json(completas);
    } catch (err) {
        console.error("Error en lectura:", err);
        res.status(500).json({ error: 'Error interno del servidor', detalles: err.message });
    }
});

app.get('/api/facturas-premio/:cliente', async (req, res) => {
    try {
        const [rows] = await db.query('SELECT COUNT(*) AS total_clientes FROM facturas WHERE cliente LIKE ?', [`%${req.params.cliente}%`]);
        res.json({ total_clientes: rows[0].total_clientes });
    } catch {
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

for (let i = 2; i <= 9; i++) {
    app.get(`/api/facturas${i}/:id`, async (req, res) => {
        try {
            const idNum = parseId(req.params.id, `GET /api/facturas${i}/:id`);
            const [rows] = await db.query(`SELECT * FROM facturas${i} WHERE id=?`, [idNum]);
            if (rows.length === 0) return res.status(404).json({ message: 'Registro no encontrado' });
            res.json(rows[0]);
        } catch (err) {
            if (err.message.startsWith('id inválido')) {
                return res.status(400).json({ error: err.message });
            }
            res.status(500).json({ error: 'Error interno del servidor' });
        }
    });
}

app.get('/api/ultima-factura', async (req, res) => {
    try {
        const [rows] = await db.query('SELECT MAX(numero) AS ultimo FROM facturas');
        const ultimo = Number(rows?.[0]?.ultimo) || 0;
        res.json({ ultimo, numero: ultimo, ultimoNumero: ultimo });
    } catch (err) {
        res.status(500).json({ error: 'Error interno del servidor', detalles: err.message });
    }
});

app.get('/api/facturas-fecha-db2/:dia/:mes/:anio', async (req, res) => {
    const { dia, mes, anio } = req.params;
    try {
        const [rows] = await db2.query('SELECT * FROM facturas WHERE dia=? AND mes=? AND anio=?', [dia, mes, anio]);
        if (!rows || rows.length === 0) return res.status(404).json({ message: 'No se encontraron facturas en BD2' });
        const completas = await Promise.all(rows.map(async (f) => {
            f.detallesOpcionales = {};
            for (let i = 2; i <= 9; i++) {
                try {
                    const [sub] = await db2.query(`SELECT * FROM facturas${i} WHERE id=?`, [f.id]);
                    f.detallesOpcionales[`factura${i}`] = sub[0] || null;
                } catch {
                    f.detallesOpcionales[`factura${i}`] = null;
                }
            }
            return f;
        }));
        res.json(completas);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/facturas-count-fechas-db2/:dia/:mes/:anio', async (req, res) => {
    const { dia, mes, anio } = req.params;
    try {
        const [rows] = await db2.query('SELECT COUNT(*) AS total FROM facturas WHERE dia=? AND mes=? AND anio=?', [dia, mes, anio]);
        res.json({ total: rows[0]?.total || 0 });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================
// PUT /api/facturas-db2/:id  (BD2 → sincroniza BD1 por numero)
// ============================================================
app.put('/api/facturas-db2/:id', async (req, res) => {
    const { id } = req.params;
    const b = req.body;
    let c2, c1;
    let warningBd1 = null;
    try {
        c2 = await db2.getConnection();
        await c2.beginTransaction();
        await aplicarUpdates(c2, id, b);
        await c2.commit();

        // Sincronizar BD1 por numero
        try {
            const idNum = parseId(id, 'PUT-bd1-lookup');
            const [f2] = await c2.query('SELECT numero FROM facturas WHERE id=?', [idNum]);
            if (f2.length > 0) {
                const numero = f2[0].numero;
                c1 = await db.getConnection();
                await c1.beginTransaction();
                const r = await sincronizarPorNumero(c1, numero, b);
                if (r.ok) {
                    await c1.commit();
                } else {
                    await c1.rollback();
                    warningBd1 = r.motivo;
                }
            } else {
                warningBd1 = 'Factura no encontrada en BD2 (raro)';
            }
        } catch (errBd1) {
            console.error('PUT en BD1 falló (BD2 ya actualizada):', errBd1.message);
            if (c1) await c1.rollback().catch(()=>{});
            warningBd1 = 'BD1 no se pudo actualizar: ' + errBd1.message;
        }

        res.json({ message: `Factura ${id} actualizada en BD2`, warning_bd1: warningBd1 });
    } catch (err) {
        if (c2) await c2.rollback().catch(()=>{});
        console.error('Error PUT /api/facturas-db2/:id:', err);
        res.status(500).json({ error: err.message });
    } finally {
        if (c2) c2.release();
        if (c1) c1.release();
    }
});

// ============================================================
// DELETE /api/facturas-db2/:id → SOLO BD2
// ============================================================
app.delete('/api/facturas-db2/:id', async (req, res) => {
    const { id } = req.params;
    let c;
    try {
        c = await db2.getConnection();
        await c.beginTransaction();
        await aplicarDelete(c, id);
        await c.commit();
        res.json({ message: 'Eliminado correctamente de BD2' });
    } catch (err) {
        if (c) await c.rollback().catch(()=>{});
        console.error('Error DELETE /api/facturas-db2/:id:', err);
        res.status(500).json({ error: err.message });
    } finally {
        if (c) c.release();
    }
});

// ============================================================
// LISTEN
// ============================================================
if (process.env.NODE_ENV !== 'production') {
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => console.log(`Express en puerto ${PORT}`));
}

module.exports = app;