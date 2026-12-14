
const fs = require("fs");
const path = require("path");
const express = require("express");
const mysql = require("mysql2/promise");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const XLSX = require("xlsx");

// ==========================================
// 1. CONFIGURACIÓN DE CONEXIÓN A MYSQL
// ==========================================
const DB_NAME = process.env.DB_NAME || "smarttrack_documento";
const DB_CONFIG = {
  host: process.env.DB_HOST || "localhost",
  port: process.env.DB_PORT || 3306,
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: DB_NAME,
  allowPublicKeyRetrieval: true
};

const app = express();
const ses = new Map();
let db;

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const CIUDADES = ["Arequipa", "Tacna", "Moquegua", "Lima", "Cusco"];
const TARIFA_KG = 3;

const EST_LABEL = {
  PRE_REGISTRADO: "Pre-registrado",
  ADMITIDO: "Admitido",
  EN_TRANSITO: "En tránsito",
  ENTREGADO: "Entregado",
  OBSERVADO: "Observado"
};

const EST_CODE = {
  "Pre-registrado": "PRE_REGISTRADO",
  "Admitido": "ADMITIDO",
  "En tránsito": "EN_TRANSITO",
  "Entregado": "ENTREGADO",
  "Observado": "OBSERVADO"
};

// ==========================================
// 2. UTILIDADES Y VALIDACIONES ESTRICTAS
// ==========================================
const fallo = (m, s = 400) => Object.assign(new Error(m), { status: s });
const h = f => (q, r) => f(q, r).then(d => {
  if (d !== undefined && !r.headersSent) r.json(d);
}).catch(e => {
  if (!e.status) console.error(e);
  if (!r.headersSent) r.status(e.status || 500).json({ error: e.status ? e.message : "Error interno del servidor" });
});

const auth = (q, ...roles) => {
  const token = q.headers.authorization || q.query.token;
  const u = ses.get(token);
  if (!u) throw fallo("Sesión expirada o no iniciada. Inicia sesión nuevamente.", 401);
  if (roles.length && !roles.includes(u.role)) throw fallo("No tienes permisos para realizar esta acción.", 403);
  return u;
};

const soloLetras = (v, campo = "El nombre") => {
  v = String(v || "").trim();
  if (!/^[\p{L}\p{M} ]{2,150}$/u.test(v)) throw fallo(`${campo} solo admite letras y espacios (2 a 150 caracteres).`);
  return v;
};

const num = (v, campo = "El valor numérico") => {
  const n = Number(String(v).replace(",", "."));
  if (!(n > 0 && n < 100000)) throw fallo(`${campo} debe ser un número mayor a 0.`);
  return n;
};

const tx = async f => {
  const c = await db.getConnection();
  try {
    await c.beginTransaction();
    const d = await f(c);
    await c.commit();
    return d;
  } catch (e) {
    await c.rollback();
    throw e;
  } finally {
    c.release();
  }
};

const ins = async (c, t, o) => (await c.query(`INSERT INTO ${t} SET ?`, [o]))[0].insertId;
const ahora = () => new Date();

const log = (c, q, u, accion, id) =>
  ins(c, "BitacoraAuditoria", {
    idUsuario: u && u.role !== "cliente" ? u.id : null,
    accion: `${u ? u.name : "Sistema"}: ${accion}`.slice(0, 100),
    entidadAfectada: "Envio",
    idRegistroAfectado: String(id),
    resultado: "OK",
    direccionIP: q.ip || "127.0.0.1",
    fechaHora: ahora()
  });

const persona = async (c, tipo, doc, nombres) => {
  const [[p]] = await c.query("SELECT idCliente, nombres=? igual FROM Cliente WHERE numeroDocumento=?", [nombres, doc]);
  if (p && !p.igual) throw fallo("Ese número de documento ya está registrado con otro nombre.");
  return p ? p.idCliente : ins(c, "Cliente", {
    tipoDocumento: tipo,
    numeroDocumento: doc,
    nombres,
    preferenciaNotificacion: "WEB",
    consentimientoDatos: 0
  });
};

const sinDoc = () => "SD-" + crypto.randomUUID().slice(0, 11);

async function evento(c, idEnvio, estado, u, ubicacion = "Agencia Ilo") {
  const id = await ins(c, "EventoTrazabilidad", {
    idEnvio,
    idUsuario: u && u.role !== "cliente" ? u.id : null,
    estado,
    ubicacion,
    fechaHora: ahora()
  });
  const [[e]] = await c.query("SELECT idRemitente, codigoSeguimiento code FROM Envio WHERE idEnvio=?", [idEnvio]);
  if (e) {
    await ins(c, "Notificacion", {
      idEvento: id,
      idCliente: e.idRemitente,
      canal: "WEB",
      mensaje: `Tu envío ${e.code} cambió a estado: ${EST_LABEL[estado] || estado} (${ubicacion})`,
      fechaEnvio: ahora(),
      estadoEntrega: "ENVIADO",
      intentos: 1
    });
  }
}

async function crearEnvio(c, d) {
  const cont = soloLetras(d.contenido, "El contenido");
  const [[m]] = await c.query(
    "SELECT 1 x FROM MercanciaRestringida WHERE activo=1 AND LOCATE(descripcion, ?) > 0 LIMIT 1",
    [cont.toLowerCase()]
  );
  if (m) throw fallo("Mercancía prohibida o restringida según normativa.");

  const [[a]] = await c.query("SELECT idAgencia FROM Agencia WHERE ciudad=?", [d.ciudad]);
  if (!a || !CIUDADES.includes(d.ciudad)) throw fallo("Agencia de destino no válida.");
  delete d.ciudad;

  const id = await ins(c, "Envio", {
    ...d,
    contenido: cont,
    codigoSeguimiento: crypto.randomUUID().slice(0, 20),
    idAgenciaOrigen: 1,
    idAgenciaDestino: a.idAgencia,
    fechaRegistro: ahora()
  });
  const code = "SH-" + (482900 + id);
  await c.query("UPDATE Envio SET codigoSeguimiento=? WHERE idEnvio=?", [code, id]);
  await ins(c, "EtiquetaQR", {
    idEnvio: id,
    codigoQR: code,
    urlSeguimiento: "/api/rastreo/" + code,
    medioEmision: "DIGITAL",
    fechaEmision: ahora()
  });
  return { id, code };
}

const cobrar = async (c, idEnvio, ciudad, kg, monto, tipoPago) => {
  const [[t]] = await c.query("SELECT idTarifa FROM Tarifa WHERE ciudadDestino=?", [ciudad]);
  await c.query("UPDATE Cotizacion SET vigente=0 WHERE idEnvio=?", [idEnvio]);
  const idCotizacion = await ins(c, "Cotizacion", {
    idEnvio,
    idTarifa: t ? t.idTarifa : 1,
    pesoFacturable: kg,
    montoFlete: kg * TARIFA_KG,
    descuento: 0,
    montoTotal: kg * TARIFA_KG,
    fechaCalculo: ahora(),
    vigente: 1
  });
  await ins(c, "Pago", {
    idEnvio,
    idCotizacion,
    tipoPago,
    monto,
    medioPago: "SIMULADO",
    estado: "APROBADO",
    fechaHora: ahora()
  });
};

// ==========================================
// 3. MIGRACIÓN SEGURA Y DATOS DE PRUEBA
// ==========================================
async function initDatabase() {
  const rootConn = await mysql.createConnection({
    host: DB_CONFIG.host,
    port: DB_CONFIG.port,
    user: DB_CONFIG.user,
    password: DB_CONFIG.password,
    allowPublicKeyRetrieval: true,
    multipleStatements: true
  });

  if (DB_NAME === "smarttrack_documento") {
    await rootConn.query("CREATE DATABASE IF NOT EXISTS smarttrack_documento CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
  }
  await rootConn.query(`USE \`${DB_NAME}\``);

  const [tablasExistentes] = await rootConn.query(`SHOW TABLES FROM \`${DB_NAME}\``);
  if (!tablasExistentes.length) {
    console.log("Creando tablas iniciales desde db.sql...");
    let sqlScript = fs.readFileSync(path.join(__dirname, "db.sql"), "utf8");
    sqlScript = sqlScript
      .replace(/DROP DATABASE[\s\S]*?;/gi, "")
      .replace(/CREATE DATABASE[\s\S]*?;/gi, "")
      .replace(/USE\s+smarttrack_documento\s*;/gi, "");
    await rootConn.query(sqlScript);
  }

  const alterCols = [
    "Cliente ADD claveHash VARCHAR(255) NULL",
    "Envio ADD valorDeclarado DECIMAL(10,2) NULL",
    "Envio ADD comentarios VARCHAR(300) NULL",
    "Envio ADD foto MEDIUMTEXT NULL"
  ];
  for (const col of alterCols) {
    await rootConn.query("ALTER TABLE " + col).catch(e => {
      if (e.code !== "ER_DUP_FIELDNAME") throw e;
    });
  }

  const [perfiles] = await rootConn.query("SELECT 1 FROM Perfil LIMIT 1");
  if (!perfiles.length) {
    const hash = p => bcrypt.hashSync(p, 10);
    await rootConn.query("INSERT INTO Perfil(idPerfil,nombre,descripcion,permisos) VALUES (1,'trabajador','Asesor de Counter y Almacén','counter,trazabilidad'),(2,'supervisor','Administrador y Auditor','reportes,bd,excel')");

    let i = 1;
    for (const c of ["Ilo", "Arequipa", "Tacna", "Moquegua", "Lima", "Cusco"]) {
      await rootConn.query(
        "INSERT INTO Agencia(idAgencia,codigoAgencia,nombre,direccion,ciudad,horarioAtencion,activo) VALUES(?,?,?,'Av. Principal S/N',?,'Lun-Sab 08:00-20:00',1)",
        [i, "AG" + i, "Agencia " + c, c]
      );
      if (c !== "Ilo") {
        await rootConn.query(
          "INSERT INTO Tarifa(ciudadOrigen,ciudadDestino,precioPorKg,montoMinimo,factorVolumetrico,fechaInicioVigencia) VALUES('Ilo',?,3,0,5000,CURDATE())",
          [c]
        );
      }
      i++;
    }

    for (const m of ["arma", "explosiv", "droga", "gasolina", "inflamable", "municion", "munición", "pirotec"]) {
      await rootConn.query(
        "INSERT INTO MercanciaRestringida(descripcion,categoria,tipoRestriccion,baseLegal,activo) VALUES(?,'Peligrosa','PROHIBIDA','Ley N.° 27314',1)",
        [m]
      );
    }

    await rootConn.query(
      "INSERT INTO Cliente(tipoDocumento,numeroDocumento,nombres,telefono,correo,preferenciaNotificacion,consentimientoDatos,fechaConsentimiento,claveHash) VALUES('DNI','45891234','María Condori','953123456','cliente@shalom.pe','WEB',1,NOW(),?)",
      [hash("cliente123")]
    );

    for (const [p, u, c, n] of [
      [1, "asesor@shalom.pe", "asesor123", "Carlos Rivera"],
      [2, "supervisor@shalom.pe", "super123", "Lucía Flores"]
    ]) {
      await rootConn.query(
        "INSERT INTO Usuario(idPerfil,idAgencia,nombreUsuario,claveHash,nombres,activo) VALUES(?,1,?,?,?,1)",
        [p, u, hash(c), n]
      );
    }
  }

  await rootConn.end();
  db = mysql.createPool(DB_CONFIG);

  const [[{ totalEnvios }]] = await db.query("SELECT COUNT(*) totalEnvios FROM Envio");
  if (totalEnvios === 0) {
    await seedDemoOrders();
  }
}

async function seedDemoOrders() {
  const [[cli1]] = await db.query("SELECT idCliente FROM Cliente WHERE correo='cliente@shalom.pe' LIMIT 1");
  const [[trab]] = await db.query("SELECT idUsuario, nombres FROM Usuario WHERE nombreUsuario='asesor@shalom.pe' LIMIT 1");
  if (!cli1 || !trab) return;

  await tx(async c => {
    const cli2 = await persona(c, "DNI", "71234567", "Jorge Mamani Quispe");
    const cli3 = await persona(c, "DNI", "40987654", "Ana Paula Torres");
    const cli4 = await persona(c, "CE", "001234567", "Luis Alberto Gómez");

    const muestras = [
      { rem: cli1.idCliente, con: cli2, dest: "Lima", serv: "AGENCIA", dir: null, cont: "Repuestos automotrices", peso: 4.5, l: 30, a: 25, h: 20, val: 350, estado: "ENTREGADO", eventos: ["PRE_REGISTRADO", "ADMITIDO", "EN_TRANSITO", "ENTREGADO"], ubic: ["Web Cliente", "Agencia Ilo", "Ruta Panamericana Sur", "Agencia Lima"] },
      { rem: cli1.idCliente, con: cli3, dest: "Arequipa", serv: "DOMICILIO", dir: "Av. Ejército 412, Cayma", cont: "Documentos contables", peso: 1.2, l: 32, a: 24, h: 5, val: 120, estado: "EN_TRANSITO", eventos: ["PRE_REGISTRADO", "ADMITIDO", "EN_TRANSITO"], ubic: ["Web Cliente", "Agencia Ilo", "En ruta hacia Arequipa"] },
      { rem: cli1.idCliente, con: cli4, dest: "Tacna", serv: "AGENCIA", dir: null, cont: "Caja con calzado deportivo", peso: 2.0, l: 35, a: 22, h: 14, val: 240, estado: "PRE_REGISTRADO", eventos: ["PRE_REGISTRADO"], ubic: ["Web Cliente"] },
      { rem: cli2, con: cli1.idCliente, dest: "Cusco", serv: "AGENCIA", dir: null, cont: "Equipo de cómputo portátil", peso: 3.8, l: 42, a: 32, h: 12, val: 2800, estado: "ADMITIDO", eventos: ["PRE_REGISTRADO", "ADMITIDO"], ubic: ["Web Cliente", "Agencia Ilo"] },
      { rem: cli3, con: cli4, dest: "Moquegua", serv: "DOMICILIO", dir: "Calle Ayacucho 215", cont: "Muestras textiles", peso: 6.0, l: 40, a: 30, h: 25, val: 500, estado: "OBSERVADO", eventos: ["PRE_REGISTRADO", "OBSERVADO"], ubic: ["Web Cliente", "Agencia Ilo"], obs: "Embalaje inadecuado" }
    ];

    for (const m of muestras) {
      const idPre = await ins(c, "PreRegistro", { idCliente: m.rem, canal: "WEB", fechaHora: ahora(), vigenciaHoras: 48, estado: "ACTIVO" });
      const fact = Math.max(m.peso, (m.l * m.a * m.h) / 5000);
      const e = await crearEnvio(c, {
        idPreRegistro: idPre,
        idRemitente: m.rem,
        idConsignatario: m.con,
        ciudad: m.dest,
        tipoEntrega: m.serv,
        direccionEntrega: m.dir,
        contenido: m.cont,
        pesoDeclarado: m.peso,
        pesoReal: m.estado !== "PRE_REGISTRADO" && m.estado !== "OBSERVADO" ? m.peso : null,
        largo: m.l,
        ancho: m.a,
        alto: m.h,
        estado: m.estado,
        valorDeclarado: m.val,
        comentarios: "Pedido de demostración inicial"
      });
      await cobrar(c, e.id, m.dest, fact, fact * TARIFA_KG, "FLETE");
      for (let idx = 0; idx < m.eventos.length; idx++) {
        await evento(c, e.id, m.eventos[idx], m.eventos[idx] === "PRE_REGISTRADO" ? null : { id: trab.idUsuario, role: "trabajador" }, m.ubic[idx]);
      }
      if (m.obs) {
        await ins(c, "Incidencia", {
          idEnvio: e.id,
          idUsuario: trab.idUsuario,
          tipo: "OBSERVADO",
          descripcion: m.obs,
          estado: "ABIERTA",
          fechaRegistro: ahora()
        });
      }
    }
  });
}

// ==========================================
// 4. RUTAS DE AUTENTICACIÓN, REGISTRO Y PERFIL CLIENTE
// ==========================================

app.post("/api/registro", h(async q => {
  const { nombre, usuario, pass, dni, cel } = q.body;
  const nombresClean = soloLetras(nombre, "El nombre completo");
  const emailClean = String(usuario || "").trim().toLowerCase();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(emailClean)) {
    throw fallo("Debes ingresar un correo electrónico válido (ejemplo: usuario@dominio.com).");
  }
  if (dni && !/^\d{8}$/.test(String(dni).trim())) {
    throw fallo("El DNI debe contener exactamente 8 dígitos numéricos.");
  }
  if (cel && !/^9\d{8}$/.test(String(cel).trim())) {
    throw fallo("El celular debe contener 9 dígitos numéricos y empezar con 9.");
  }
  if (!pass || String(pass).length < 6) {
    throw fallo("La contraseña debe tener al menos 6 caracteres.");
  }

  const dniFinal = dni ? String(dni).trim() : sinDoc();
  const celFinal = cel ? String(cel).trim() : null;

  return tx(async c => {
    const [[existe]] = await c.query("SELECT idCliente FROM Cliente WHERE correo=? LIMIT 1", [emailClean]);
    if (existe) throw fallo("Ese correo electrónico ya está registrado. Inicia sesión o usa otro.");

    if (!dniFinal.startsWith("SD-")) {
      const [[existeDni]] = await c.query("SELECT idCliente FROM Cliente WHERE numeroDocumento=? LIMIT 1", [dniFinal]);
      if (existeDni) throw fallo("Ese número de DNI ya está asociado a otra cuenta.");
    }

    const claveHash = bcrypt.hashSync(String(pass), 10);
    const idCliente = await ins(c, "Cliente", {
      tipoDocumento: "DNI",
      numeroDocumento: dniFinal,
      nombres: nombresClean,
      telefono: celFinal,
      correo: emailClean,
      preferenciaNotificacion: "WEB",
      consentimientoDatos: 1,
      fechaConsentimiento: ahora(),
      claveHash
    });

    const user = {
      id: idCliente,
      name: nombresClean,
      email: emailClean,
      role: "cliente",
      dni: dniFinal.startsWith("SD-") ? "" : dniFinal,
      cel: celFinal || ""
    };
    const token = crypto.randomUUID();
    ses.set(token, user);
    await log(c, q, user, `registro de nuevo cliente (${emailClean})`, idCliente);
    return { token, user };
  });
}));

app.post("/api/login", h(async q => {
  const { email, pass, role } = q.body;
  const loginInput = String(email || "").trim().toLowerCase();
  if (!loginInput || !pass) throw fallo("Ingresa tu correo electrónico y contraseña.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(loginInput)) {
    throw fallo("Ingresa un correo electrónico válido con @.");
  }

  let u;
  if (role === "cliente") {
    [[u]] = await db.query(
      "SELECT idCliente id, nombres name, correo email, telefono cel, IF(numeroDocumento LIKE 'SD-%','',numeroDocumento) dni, claveHash, 'cliente' role FROM Cliente WHERE correo=? LIMIT 1",
      [loginInput]
    );
  } else {
    [[u]] = await db.query(
      "SELECT idUsuario id, nombres name, nombreUsuario email, claveHash, p.nombre role FROM Usuario JOIN Perfil p USING(idPerfil) WHERE nombreUsuario=? AND p.nombre=? AND activo=1 LIMIT 1",
      [loginInput, role]
    );
  }

  if (!u || !u.claveHash || !bcrypt.compareSync(String(pass), u.claveHash)) {
    throw fallo("Correo, contraseña o perfil incorrectos.", 401);
  }

  delete u.claveHash;
  const token = crypto.randomUUID();
  ses.set(token, u);
  return { token, user: u };
}));

app.post("/api/logout", h(async q => {
  ses.delete(q.headers.authorization);
  return { ok: true };
}));

app.put("/api/perfil", h(async q => {
  const u = auth(q, "cliente");
  const emailClean = String(q.body.email || "").trim().toLowerCase();
  const celClean = String(q.body.cel || "").trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(emailClean)) {
    throw fallo("Debes ingresar un correo electrónico válido.");
  }
  if (!/^9\d{8}$/.test(celClean)) {
    throw fallo("El celular debe tener 9 dígitos numéricos y empezar con 9.");
  }

  return tx(async c => {
    const [[dup]] = await c.query(
      "SELECT idCliente FROM Cliente WHERE correo=? AND idCliente<>? LIMIT 1",
      [emailClean, u.id]
    );
    if (dup) throw fallo("Ese correo electrónico ya está siendo usado por otra cuenta.");

    await c.query(
      "UPDATE Cliente SET correo=?, telefono=? WHERE idCliente=?",
      [emailClean, celClean, u.id]
    );

    u.email = emailClean;
    u.cel = celClean;
    await log(c, q, u, `actualización de perfil (${emailClean})`, u.id);
    return { ok: true, user: u };
  });
}));

// ==========================================
// 5. RUTAS DE ENVÍOS, COTIZACIÓN Y SEGUIMIENTO
// ==========================================

app.get("/api/envios", h(async q => {
  const u = auth(q);
  const mio = u.role === "cliente";
  const ult = col => `(SELECT ${col} FROM EventoTrazabilidad v LEFT JOIN Usuario us USING(idUsuario) WHERE v.idEnvio=e.idEnvio ORDER BY v.idEvento DESC LIMIT 1)`;

  const [filas] = await db.query(
    `SELECT 
      e.idEnvio,
      e.codigoSeguimiento code,
      DATE_FORMAT(e.fechaRegistro, '%Y-%m-%d %H:%i') fecha,
      r.correo owner,
      r.nombres rem,
      d.nombres con,
      a.ciudad dest,
      e.contenido cont,
      e.pesoDeclarado peso,
      e.pesoReal,
      e.largo,
      e.ancho,
      e.alto,
      e.estado,
      IF(r.numeroDocumento LIKE 'SD-%', NULL, r.numeroDocumento) dni,
      r.telefono cel,
      d.tipoDocumento tdoc,
      IF(d.numeroDocumento LIKE 'SD-%', NULL, d.numeroDocumento) doc,
      LOWER(e.tipoEntrega) serv,
      e.direccionEntrega dir,
      e.valorDeclarado val,
      e.comentarios com,
      e.foto,
      ${ult("DATE_FORMAT(v.fechaHora,'%d/%m %H:%i')")} hora,
      ${ult("v.ubicacion")} ubicacionActual,
      ${ult("us.nombres")} por,
      (SELECT modoRegistro='MANUAL' FROM Admision x WHERE x.idEnvio=e.idEnvio LIMIT 1) manual,
      (SELECT descripcion FROM Incidencia i WHERE i.idEnvio=e.idEnvio AND i.estado='ABIERTA' ORDER BY idIncidencia DESC LIMIT 1) obs,
      (SELECT SUM(monto) FROM Pago p WHERE p.idEnvio=e.idEnvio) pagado,
      (SELECT pesoFacturable FROM Cotizacion cot WHERE cot.idEnvio=e.idEnvio AND cot.vigente=1 ORDER BY idCotizacion DESC LIMIT 1) pesoFacturable
    FROM Envio e
    JOIN Cliente r ON r.idCliente = e.idRemitente
    JOIN Cliente d ON d.idCliente = e.idConsignatario
    JOIN Agencia a ON a.idAgencia = e.idAgenciaDestino
    ${mio ? "WHERE e.idRemitente = ?" : ""}
    ORDER BY e.idEnvio DESC`,
    mio ? [u.id] : []
  );

  return filas.map(o => ({
    ...o,
    estado: EST_LABEL[o.estado] || o.estado,
    peso: Number(o.peso),
    pesoReal: o.pesoReal ? Number(o.pesoReal) : null,
    largo: Number(o.largo || 0),
    ancho: Number(o.ancho || 0),
    alto: Number(o.alto || 0),
    manual: !!o.manual,
    pagado: Number(o.pagado || 0),
    pesoFacturable: Number(o.pesoFacturable || o.peso)
  }));
}));

app.post("/api/envios", h(async q => {
  const u = auth(q, "cliente");
  const b = q.body;
  const real = num(b.peso, "El peso real");
  const l = num(b.l, "El largo");
  const an = num(b.a, "El ancho");
  const al = num(b.h, "El alto");
  const fact = Math.max(real, (l * an * al) / 5000);

  const dom = b.serv === "domicilio";
  const dir = dom ? String(b.dir || "").trim().slice(0, 200) : null;
  const foto = String(b.foto || "");
  const tdoc = b.tdoc === "CE" ? "CE" : "DNI";

  if (!/^\d{8}$/.test(b.dni) || !/^9\d{8}$/.test(b.cel)) {
    throw fallo("Revisa el DNI (8 dígitos) y el celular (9 dígitos empezando en 9).");
  }
  if (!(tdoc === "CE" ? /^\d{9,12}$/ : /^\d{8}$/).test(b.doc)) {
    throw fallo("Documento del consignatario no válido.");
  }
  if (dom && !dir) throw fallo("Falta ingresar la dirección de entrega a domicilio.");
  if (!b.acepta) throw fallo("Debes aceptar el tratamiento de datos personales.");
  if (foto && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(foto)) {
    throw fallo("Formato de fotografía no válido.");
  }

  return tx(async c => {
    await c.query(
      "UPDATE Cliente SET numeroDocumento=?, telefono=?, consentimientoDatos=1, fechaConsentimiento=NOW() WHERE idCliente=?",
      [b.dni, b.cel, u.id]
    ).catch(e => {
      throw e.code === "ER_DUP_ENTRY" ? fallo("Ese DNI ya está registrado a otra cuenta.") : e;
    });

    const idPreRegistro = await ins(c, "PreRegistro", {
      idCliente: u.id,
      canal: "WEB",
      fechaHora: ahora(),
      vigenciaHoras: 48,
      estado: "ACTIVO"
    });

    const e = await crearEnvio(c, {
      idPreRegistro,
      idRemitente: u.id,
      idConsignatario: await persona(c, tdoc, b.doc, soloLetras(b.con, "El nombre del consignatario")),
      ciudad: b.dest,
      tipoEntrega: dom ? "DOMICILIO" : "AGENCIA",
      direccionEntrega: dir,
      contenido: b.cont,
      pesoDeclarado: real,
      largo: l,
      ancho: an,
      alto: al,
      estado: "PRE_REGISTRADO",
      valorDeclarado: num(b.val, "El valor declarado"),
      comentarios: String(b.com || "").slice(0, 300),
      foto: foto || null
    });

    await cobrar(c, e.id, b.dest, fact, fact * TARIFA_KG, "FLETE");
    await evento(c, e.id, "PRE_REGISTRADO", u, "Portal Web Cliente");
    await log(c, q, u, "pre-registro " + e.code, e.id);
    return { code: e.code };
  });
}));

const admitir = (c, idEnvio, u, kg, decl, modoRegistro, seg) =>
  ins(c, "Admision", {
    idEnvio,
    idUsuario: u.id,
    idAgencia: 1,
    fechaHora: ahora(),
    pesoVerificado: kg,
    toleranciaPesoPct: Math.min(999, 50 / decl),
    tiempoAtencionSeg: seg,
    modoRegistro
  });

app.post("/api/envios/manual", h(async q => {
  const u = auth(q, "trabajador", "supervisor");
  const b = q.body;
  const peso = num(b.peso, "El peso");
  const l = b.l ? num(b.l, "El largo") : 0;
  const an = b.a ? num(b.a, "El ancho") : 0;
  const al = b.h ? num(b.h, "El alto") : 0;
  const fact = Math.max(peso, (l * an * al) / 5000);

  return tx(async c => {
    const e = await crearEnvio(c, {
      idRemitente: await persona(c, "DNI", sinDoc(), soloLetras(b.rem, "El remitente")),
      idConsignatario: await persona(c, "DNI", sinDoc(), soloLetras(b.con, "El consignatario")),
      ciudad: b.dest,
      tipoEntrega: "AGENCIA",
      contenido: b.cont,
      pesoDeclarado: peso,
      pesoReal: peso,
      largo: l,
      ancho: an,
      alto: al,
      estado: "ADMITIDO"
    });
    await admitir(c, e.id, u, peso, peso, "MANUAL", 0);
    await cobrar(c, e.id, b.dest, fact, fact * TARIFA_KG, "FLETE");
    await evento(c, e.id, "ADMITIDO", u, "Counter Agencia Ilo");
    await log(c, q, u, "registro manual " + e.code, e.id);
    return { code: e.code };
  });
}));

app.post("/api/envios/:code/estado", h(async q => {
  const u = auth(q, "trabajador", "supervisor");
  const { estado, peso, recot, motivo, ubicacion, seg } = q.body;

  if (!EST_CODE[estado]) throw fallo("Estado no válido.");
  if (estado === "Observado" && !motivo) throw fallo("Selecciona o escribe el motivo de observación.");

  return tx(async c => {
    const [[e]] = await c.query(
      "SELECT e.*, a.ciudad FROM Envio e JOIN Agencia a ON a.idAgencia=e.idAgenciaDestino WHERE codigoSeguimiento=? FOR UPDATE",
      [q.params.code]
    );
    if (!e) throw fallo("Envío no encontrado.");
    if (e.estado === "ENTREGADO") throw fallo("Este envío ya figura como Entregado.");

    const id = e.idEnvio;
    const nuevo = EST_CODE[estado];
    const ubicFinal = String(ubicacion || "").trim() || (
      nuevo === "ADMITIDO" ? "Agencia Ilo (Counter)" :
      nuevo === "EN_TRANSITO" ? `En ruta hacia ${e.ciudad}` :
      nuevo === "ENTREGADO" ? `Agencia ${e.ciudad} (Entregado)` :
      "Agencia Ilo"
    );

    if (nuevo === "ADMITIDO") {
      const kg = num(peso || e.pesoDeclarado, "El peso en balanza");
      if (Math.abs(kg - e.pesoDeclarado) > 0.5 && !recot) {
        throw fallo("El peso excede la tolerancia (±0.50 kg). Confirma recotización.");
      }
      if (recot) {
        const [[p]] = await c.query("SELECT SUM(monto) t FROM Pago WHERE idEnvio=?", [id]);
        const dif = kg * TARIFA_KG - Number(p.t || 0);
        if (dif > 0) await cobrar(c, id, e.ciudad, kg, dif, "RECOTIZACION");
      }
      const [[admExist]] = await c.query("SELECT idAdmision FROM Admision WHERE idEnvio=?", [id]);
      if (!admExist) {
        await admitir(c, id, u, kg, e.pesoDeclarado, "EXPRESS", Math.min(Number(seg) || 0, 86400));
      }
      await c.query("UPDATE Envio SET pesoReal=? WHERE idEnvio=?", [kg, id]);
      await c.query("UPDATE Incidencia SET estado='CERRADA', fechaCierre=NOW() WHERE idEnvio=?", [id]);
    } else if (nuevo === "OBSERVADO") {
      await ins(c, "Incidencia", {
        idEnvio: id,
        idUsuario: u.id,
        tipo: "OBSERVADO",
        descripcion: String(motivo).slice(0, 500),
        estado: "ABIERTA",
        fechaRegistro: ahora()
      });
    }

    await c.query("UPDATE Envio SET estado=? WHERE idEnvio=?", [nuevo, id]);
    await evento(c, id, nuevo, u, ubicFinal);
    await log(c, q, u, `${q.params.code} -> ${estado} (${ubicFinal})`, id);
    return { ok: true };
  });
}));

app.get("/api/rastreo/:code", h(async q => {
  const code = String(q.params.code || "").trim().toUpperCase();
  const [[o]] = await db.query(
    `SELECT e.idEnvio, e.codigoSeguimiento code, e.estado, e.contenido cont, e.pesoDeclarado peso,
            e.largo, e.ancho, e.alto, DATE_FORMAT(e.fechaRegistro, '%d/%m/%Y %H:%i') fecha,
            ao.ciudad origen, ad.ciudad dest, r.nombres rem, d.nombres con, e.idRemitente
     FROM Envio e
     JOIN Agencia ao ON ao.idAgencia = e.idAgenciaOrigen
     JOIN Agencia ad ON ad.idAgencia = e.idAgenciaDestino
     JOIN Cliente r ON r.idCliente = e.idRemitente
     JOIN Cliente d ON d.idCliente = e.idConsignatario
     WHERE e.codigoSeguimiento = ?`,
    [code]
  );
  if (!o) return {};

  const [historial] = await db.query(
    `SELECT v.estado, v.ubicacion, DATE_FORMAT(v.fechaHora, '%d/%m/%Y %H:%i') fechaHora,
            COALESCE(us.nombres, 'Sistema / Cliente') responsable
     FROM EventoTrazabilidad v
     LEFT JOIN Usuario us ON us.idUsuario = v.idUsuario
     WHERE v.idEnvio = ?
     ORDER BY v.idEvento ASC`,
    [o.idEnvio]
  );

  return {
    ...o,
    estado: EST_LABEL[o.estado] || o.estado,
    historial: historial.map(x => ({
      ...x,
      estado: EST_LABEL[x.estado] || x.estado
    }))
  };
}));

// ==========================================
// 6. PANEL DEL SUPERVISOR: BITÁCORA, CLIENTES, TRABAJADORES, VISOR BD Y EXCEL
// ==========================================

app.get("/api/bitacora", h(async q => {
  auth(q, "supervisor");
  const [f] = await db.query(
    "SELECT idAsiento, DATE_FORMAT(fechaHora,'%d/%m/%Y %H:%i:%s') fecha, accion, entidadAfectada, idRegistroAfectado, direccionIP FROM BitacoraAuditoria ORDER BY idAsiento DESC LIMIT 100"
  );
  return f;
}));

app.get("/api/personas", h(async q => {
  const u = auth(q, "trabajador", "supervisor");
  const [clientes] = await db.query(
    `SELECT c.idCliente, c.tipoDocumento, IF(c.numeroDocumento LIKE 'SD-%','Sin DNI',c.numeroDocumento) numeroDocumento,
            c.nombres, COALESCE(c.telefono,'-') telefono, COALESCE(c.correo,'-') correo,
            IF(c.claveHash IS NOT NULL, 'Registrado Web', 'Consignatario') tipoCuenta,
            (SELECT COUNT(*) FROM Envio e WHERE e.idRemitente = c.idCliente) totalEnvios
     FROM Cliente c ORDER BY c.idCliente DESC`
  );

  let trabajadores = [];
  if (u.role === "supervisor") {
    [trabajadores] = await db.query(
      `SELECT u.idUsuario, u.nombres, u.nombreUsuario, p.nombre perfil, a.nombre agencia, u.activo,
              (SELECT COUNT(*) FROM EventoTrazabilidad ev WHERE ev.idUsuario = u.idUsuario) accionesRealizadas
       FROM Usuario u
       JOIN Perfil p ON p.idPerfil = u.idPerfil
       LEFT JOIN Agencia a ON a.idAgencia = u.idAgencia
       ORDER BY u.idUsuario ASC`
    );
  }
  return { clientes, trabajadores };
}));

app.get("/api/admin/db/meta", h(async q => {
  auth(q, "supervisor");
  const [tablas] = await db.query(
    `SELECT TABLE_NAME nombre, TABLE_ROWS filasAprox, TABLE_COMMENT comentario
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = ?
     ORDER BY TABLE_NAME`,
    [DB_NAME]
  );

  const [columnas] = await db.query(
    `SELECT TABLE_NAME tabla, COLUMN_NAME columna, COLUMN_TYPE tipo, IS_NULLABLE nulo, COLUMN_KEY llave
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ?
     ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    [DB_NAME]
  );

  const [relaciones] = await db.query(
    `SELECT TABLE_NAME tablaOrigen, COLUMN_NAME columnaOrigen,
            REFERENCED_TABLE_NAME tablaDestino, REFERENCED_COLUMN_NAME columnaDestino
     FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
     ORDER BY TABLE_NAME`,
    [DB_NAME]
  );

  return { tablas, columnas, relaciones };
}));

app.get("/api/admin/db/tabla/:nombre", h(async q => {
  auth(q, "supervisor");
  const tabla = String(q.params.nombre || "");
  const [validas] = await db.query(
    "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
    [DB_NAME, tabla]
  );
  if (!validas.length) throw fallo("La tabla solicitada no existe.", 404);

  const [rows] = await db.query(`SELECT * FROM \`${tabla}\` LIMIT 200`);
  const limpias = rows.map(r => {
    const copia = { ...r };
    if ("claveHash" in copia) copia.claveHash = copia.claveHash ? "[PROTEGIDO BCRYPT]" : null;
    if ("foto" in copia && copia.foto) copia.foto = "[IMAGEN BASE64]";
    return copia;
  });
  return { tabla, registros: limpias };
}));

app.get("/api/admin/exportar", h(async (q, r) => {
  const u = auth(q, "supervisor");
  const tipo = q.query.tipo || "completo";
  const codigosFiltro = q.query.codigos ? String(q.query.codigos).split(",").filter(Boolean) : null;

  const wb = XLSX.utils.book_new();

  if (tipo === "completo" || tipo === "pedidos") {
    let sqlPedidos = `
      SELECT e.codigoSeguimiento AS Codigo,
             DATE_FORMAT(e.fechaRegistro, '%Y-%m-%d %H:%i') AS Fecha_Registro,
             r.nombres AS Remitente,
             d.nombres AS Consignatario,
             ao.ciudad AS Origen,
             ad.ciudad AS Destino,
             e.tipoEntrega AS Modalidad,
             e.contenido AS Contenido,
             e.pesoDeclarado AS Peso_Declarado_KG,
             COALESCE(e.pesoReal, e.pesoDeclarado) AS Peso_Real_KG,
             CONCAT(e.largo, 'x', e.ancho, 'x', e.alto) AS Dimensiones_CM,
             e.estado AS Estado,
             COALESCE((SELECT SUM(monto) FROM Pago p WHERE p.idEnvio = e.idEnvio), 0) AS Tarifa_Pagada_PEN
      FROM Envio e
      JOIN Cliente r ON r.idCliente = e.idRemitente
      JOIN Cliente d ON d.idCliente = e.idConsignatario
      JOIN Agencia ao ON ao.idAgencia = e.idAgenciaOrigen
      JOIN Agencia ad ON ad.idAgencia = e.idAgenciaDestino
    `;
    const params = [];
    if (codigosFiltro && codigosFiltro.length) {
      sqlPedidos += ` WHERE e.codigoSeguimiento IN (${codigosFiltro.map(() => "?").join(",")})`;
      params.push(...codigosFiltro);
    }
    sqlPedidos += " ORDER BY e.idEnvio DESC";
    const [pedidos] = await db.query(sqlPedidos, params);
    const pedidosFormateados = pedidos.map(p => ({ ...p, Estado: EST_LABEL[p.Estado] || p.Estado }));
    const wsPedidos = XLSX.utils.json_to_sheet(pedidosFormateados.length ? pedidosFormateados : [{ Mensaje: "Sin pedidos registrados" }]);
    XLSX.utils.book_append_sheet(wb, wsPedidos, "Pedidos");
  }

  if (tipo === "completo" || tipo === "clientes") {
    const [clientes] = await db.query(`
      SELECT idCliente AS ID,
             tipoDocumento AS Tipo_Doc,
             IF(numeroDocumento LIKE 'SD-%', 'No registrado', numeroDocumento) AS Documento,
             nombres AS Nombre_Completo,
             COALESCE(telefono, '-') AS Telefono,
             COALESCE(correo, '-') AS Correo,
             IF(claveHash IS NOT NULL, 'Cuenta Web', 'Consignatario') AS Tipo_Cliente
      FROM Cliente ORDER BY idCliente DESC
    `);
    const wsClientes = XLSX.utils.json_to_sheet(clientes);
    XLSX.utils.book_append_sheet(wb, wsClientes, "Clientes");
  }

  if (tipo === "completo" || tipo === "estadisticas") {
    const [statsEstado] = await db.query(`
      SELECT estado AS Estado_Codigo, COUNT(*) AS Cantidad_Pedidos, SUM(pesoDeclarado) AS Peso_Total_KG
      FROM Envio GROUP BY estado
    `);
    const [statsDestino] = await db.query(`
      SELECT a.ciudad AS Agencia_Destino, COUNT(*) AS Total_Envios,
             COALESCE(SUM((SELECT SUM(monto) FROM Pago p WHERE p.idEnvio = e.idEnvio)), 0) AS Ingresos_PEN
      FROM Envio e JOIN Agencia a ON a.idAgencia = e.idAgenciaDestino
      GROUP BY a.ciudad
    `);
    const resumen = [
      ...statsEstado.map(s => ({ Categoria: "Por Estado", Detalle: EST_LABEL[s.Estado_Codigo] || s.Estado_Codigo, Cantidad: s.Cantidad_Pedidos, Valor_Extra: `${Number(s.Peso_Total_KG || 0).toFixed(2)} kg` })),
      ...statsDestino.map(d => ({ Categoria: "Por Destino", Detalle: d.Agencia_Destino, Cantidad: d.Total_Envios, Valor_Extra: `S/ ${Number(d.Ingresos_PEN || 0).toFixed(2)}` }))
    ];
    const wsStats = XLSX.utils.json_to_sheet(resumen.length ? resumen : [{ Info: "Sin estadísticas aún" }]);
    XLSX.utils.book_append_sheet(wb, wsStats, "Estadisticas");
  }

  const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const fechaArchivo = new Date().toISOString().slice(0, 10);
  const nombreArchivo = `SmartTrack_Shalom_${tipo}_${fechaArchivo}.xlsx`;

  await tx(c => log(c, q, u, `Exportación Excel (${tipo})`, 0));

  r.setHeader("Content-Disposition", `attachment; filename="${nombreArchivo}"`);
  r.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  r.send(buffer);
}));

const PORT = process.env.PORT || 3000;
initDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`✅ SmartTrack Shalom conectado a MySQL y ejecutándose en http://localhost:${PORT}`);
    });
  })
  .catch(err => {
    console.error("❌ Error al iniciar el servidor o conectar con MySQL:", err.message);
    process.exit(1);
  });
