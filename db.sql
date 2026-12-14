-- SmartTrack Shalom: Esquema original (Tablas 26 y 27) + Migración segura v2.0
CREATE DATABASE IF NOT EXISTS smarttrack_documento CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE smarttrack_documento;

CREATE TABLE IF NOT EXISTS Cliente (
  idCliente INT AUTO_INCREMENT PRIMARY KEY,
  tipoDocumento VARCHAR(10) NOT NULL,
  numeroDocumento VARCHAR(15) NOT NULL UNIQUE,
  nombres VARCHAR(150) NOT NULL,
  telefono VARCHAR(15) NULL,
  correo VARCHAR(100) NULL,
  direccion VARCHAR(200) NULL,
  preferenciaNotificacion VARCHAR(10) NOT NULL,
  consentimientoDatos BOOLEAN NOT NULL,
  fechaConsentimiento DATETIME NULL,
  claveHash VARCHAR(255) NULL
);

CREATE TABLE IF NOT EXISTS PreRegistro (
  idPreRegistro INT AUTO_INCREMENT PRIMARY KEY,
  idCliente INT NOT NULL,
  idKiosco INT NULL,
  canal VARCHAR(10) NOT NULL,
  fechaHora DATETIME NOT NULL,
  vigenciaHoras INT NOT NULL,
  estado VARCHAR(10) NOT NULL
);

CREATE TABLE IF NOT EXISTS Envio (
  idEnvio INT AUTO_INCREMENT PRIMARY KEY,
  codigoSeguimiento VARCHAR(20) NOT NULL UNIQUE,
  idPreRegistro INT NULL UNIQUE,
  idRemitente INT NOT NULL,
  idConsignatario INT NOT NULL,
  idAgenciaOrigen INT NOT NULL,
  idAgenciaDestino INT NOT NULL,
  tipoEntrega VARCHAR(10) NOT NULL,
  direccionEntrega VARCHAR(200) NULL,
  contenido VARCHAR(255) NOT NULL,
  pesoDeclarado DECIMAL(8,2) NOT NULL,
  pesoReal DECIMAL(8,2) NULL,
  largo DECIMAL(6,2) NOT NULL,
  ancho DECIMAL(6,2) NOT NULL,
  alto DECIMAL(6,2) NOT NULL,
  fechaRegistro DATETIME NOT NULL,
  estado VARCHAR(20) NOT NULL,
  valorDeclarado DECIMAL(10,2) NULL,
  comentarios VARCHAR(300) NULL,
  foto MEDIUMTEXT NULL
);

CREATE TABLE IF NOT EXISTS EtiquetaQR (
  idEtiqueta INT AUTO_INCREMENT PRIMARY KEY,
  idEnvio INT NOT NULL UNIQUE,
  codigoQR VARCHAR(255) NOT NULL,
  urlSeguimiento VARCHAR(255) NOT NULL,
  medioEmision VARCHAR(10) NOT NULL,
  fechaEmision DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS MercanciaRestringida (
  idMercancia INT AUTO_INCREMENT PRIMARY KEY,
  descripcion VARCHAR(150) NOT NULL,
  categoria VARCHAR(50) NOT NULL,
  tipoRestriccion VARCHAR(12) NOT NULL,
  baseLegal VARCHAR(100) NOT NULL,
  activo BOOLEAN NOT NULL
);

CREATE TABLE IF NOT EXISTS Tarifa (
  idTarifa INT AUTO_INCREMENT PRIMARY KEY,
  ciudadOrigen VARCHAR(60) NOT NULL,
  ciudadDestino VARCHAR(60) NOT NULL,
  precioPorKg DECIMAL(10,2) NOT NULL,
  montoMinimo DECIMAL(10,2) NOT NULL,
  factorVolumetrico DECIMAL(8,2) NOT NULL,
  fechaInicioVigencia DATE NOT NULL,
  fechaFinVigencia DATE NULL
);

CREATE TABLE IF NOT EXISTS Cotizacion (
  idCotizacion INT AUTO_INCREMENT PRIMARY KEY,
  idEnvio INT NOT NULL,
  idTarifa INT NOT NULL,
  pesoFacturable DECIMAL(8,2) NOT NULL,
  montoFlete DECIMAL(10,2) NOT NULL,
  descuento DECIMAL(10,2) NOT NULL,
  montoTotal DECIMAL(10,2) NOT NULL,
  fechaCalculo DATETIME NOT NULL,
  vigente BOOLEAN NOT NULL
);

CREATE TABLE IF NOT EXISTS Pago (
  idPago INT AUTO_INCREMENT PRIMARY KEY,
  idEnvio INT NOT NULL,
  idCotizacion INT NOT NULL,
  tipoPago VARCHAR(12) NOT NULL,
  monto DECIMAL(10,2) NOT NULL,
  medioPago VARCHAR(20) NOT NULL,
  idTransaccion VARCHAR(50) NULL UNIQUE,
  estado VARCHAR(12) NOT NULL,
  fechaHora DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS Admision (
  idAdmision INT AUTO_INCREMENT PRIMARY KEY,
  idEnvio INT NOT NULL UNIQUE,
  idUsuario INT NOT NULL,
  idAgencia INT NOT NULL,
  idTicket INT NULL UNIQUE,
  fechaHora DATETIME NOT NULL,
  pesoVerificado DECIMAL(8,2) NOT NULL,
  toleranciaPesoPct DECIMAL(5,2) NOT NULL,
  tiempoAtencionSeg INT NOT NULL,
  modoRegistro VARCHAR(12) NOT NULL,
  observaciones VARCHAR(255) NULL
);

CREATE TABLE IF NOT EXISTS Agencia (
  idAgencia INT AUTO_INCREMENT PRIMARY KEY,
  codigoAgencia VARCHAR(10) NOT NULL UNIQUE,
  nombre VARCHAR(100) NOT NULL,
  direccion VARCHAR(200) NOT NULL,
  ciudad VARCHAR(60) NOT NULL,
  horarioAtencion VARCHAR(100) NULL,
  activo BOOLEAN NOT NULL
);

CREATE TABLE IF NOT EXISTS Kiosco (
  idKiosco INT AUTO_INCREMENT PRIMARY KEY,
  idAgencia INT NOT NULL,
  codigoKiosco VARCHAR(10) NOT NULL UNIQUE,
  estado VARCHAR(15) NOT NULL
);

CREATE TABLE IF NOT EXISTS TicketTurno (
  idTicket INT AUTO_INCREMENT PRIMARY KEY,
  idKiosco INT NOT NULL,
  numeroTurno VARCHAR(10) NOT NULL,
  fechaHoraEmision DATETIME NOT NULL,
  fechaHoraAtencion DATETIME NULL,
  estado VARCHAR(10) NOT NULL
);

CREATE TABLE IF NOT EXISTS Consulta (
  idConsulta INT AUTO_INCREMENT PRIMARY KEY,
  idCliente INT NULL,
  idEnvio INT NULL,
  canal VARCHAR(10) NOT NULL,
  textoConsulta VARCHAR(1000) NOT NULL,
  intencion VARCHAR(15) NOT NULL,
  respuesta VARCHAR(1000) NULL,
  tiempoRespuestaSeg DECIMAL(6,2) NOT NULL,
  resueltaPorBot BOOLEAN NOT NULL,
  fechaHora DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS Incidencia (
  idIncidencia INT AUTO_INCREMENT PRIMARY KEY,
  idConsulta INT NULL UNIQUE,
  idEnvio INT NULL,
  idUsuario INT NULL,
  tipo VARCHAR(20) NOT NULL,
  descripcion VARCHAR(500) NOT NULL,
  areaDerivada VARCHAR(60) NULL,
  estado VARCHAR(10) NOT NULL,
  fechaRegistro DATETIME NOT NULL,
  fechaCierre DATETIME NULL,
  conformidadCliente BOOLEAN NULL
);

CREATE TABLE IF NOT EXISTS EventoTrazabilidad (
  idEvento INT AUTO_INCREMENT PRIMARY KEY,
  idEnvio INT NOT NULL,
  idUsuario INT NULL,
  estado VARCHAR(20) NOT NULL,
  ubicacion VARCHAR(150) NOT NULL,
  fechaHora DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS Notificacion (
  idNotificacion INT AUTO_INCREMENT PRIMARY KEY,
  idEvento INT NOT NULL,
  idCliente INT NOT NULL,
  canal VARCHAR(10) NOT NULL,
  mensaje VARCHAR(500) NOT NULL,
  fechaEnvio DATETIME NOT NULL,
  estadoEntrega VARCHAR(10) NOT NULL,
  intentos INT NOT NULL
);

CREATE TABLE IF NOT EXISTS Usuario (
  idUsuario INT AUTO_INCREMENT PRIMARY KEY,
  idPerfil INT NOT NULL,
  idAgencia INT NULL,
  nombreUsuario VARCHAR(50) NOT NULL UNIQUE,
  claveHash VARCHAR(255) NOT NULL,
  nombres VARCHAR(150) NOT NULL,
  activo BOOLEAN NOT NULL
);

CREATE TABLE IF NOT EXISTS Perfil (
  idPerfil INT AUTO_INCREMENT PRIMARY KEY,
  nombre VARCHAR(40) NOT NULL UNIQUE,
  descripcion VARCHAR(200) NULL,
  permisos VARCHAR(500) NOT NULL
);

CREATE TABLE IF NOT EXISTS BitacoraAuditoria (
  idAsiento INT AUTO_INCREMENT PRIMARY KEY,
  idUsuario INT NULL,
  accion VARCHAR(100) NOT NULL,
  entidadAfectada VARCHAR(50) NOT NULL,
  idRegistroAfectado VARCHAR(20) NULL,
  resultado VARCHAR(10) NOT NULL,
  direccionIP VARCHAR(45) NOT NULL,
  fechaHora DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS ReporteAtencion (
  idReporte INT AUTO_INCREMENT PRIMARY KEY,
  idUsuario INT NOT NULL,
  idAgencia INT NULL,
  fechaInicio DATE NOT NULL,
  fechaFin DATE NOT NULL,
  tiempoPromAtencionSeg DECIMAL(8,2) NOT NULL,
  tiempoPromEsperaSeg DECIMAL(8,2) NOT NULL,
  porcentajeAutoservicio DECIMAL(5,2) NOT NULL,
  porcentajeResueltasBot DECIMAL(5,2) NOT NULL,
  consultasDerivadas INT NOT NULL,
  formatoExportacion VARCHAR(10) NULL,
  fechaGeneracion DATETIME NOT NULL
);

-- Nota: Si ya creaste las llaves foráneas antes, no es necesario volver a ejecutarlas.
-- El servidor (server.js) verifica y migra automáticamente las columnas faltantes sin borrar datos.