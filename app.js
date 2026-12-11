/* ==========================================================================
   Escuela de Líderes - Comunidad Cristiana Agua Viva Surco
   Versión con Supabase: datos compartidos en tiempo real entre dispositivos.
   ========================================================================== */

(function(){
"use strict";

var SESSION_KEY = "edl_aguaviva_session_v1"; // solo guarda la sesión de ESTE dispositivo
var TOTAL_SEMANAS = 9;
var NOTA_MINIMA_APROBATORIA = 13;      // NOTA ESCUELA mínima
var NOTA_MINIMA_TRABAJO_EXAMEN = 12;   // mínimo en Trabajo Final y Examen Final
var MIN_CLASES_APROBAR = 6;            // clases a las que hay que asistir como mínimo
var PUNTOS_POR_SEMANA = 2.222;         // valor de cada semana en asistencia/devocional/versículo/intercesión
var QR_PREFIX = "AGUAVIVA-EDL:";

// ---------------------------------------------------------------------
// Cliente Supabase
// ---------------------------------------------------------------------
var supabase = null;
var configOk = false;

function initSupabaseClient(){
  var cfg = window.EDL_CONFIG || {};
  if(!cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY ||
     cfg.SUPABASE_URL.indexOf("YOUR-PROJECT") > -1 || cfg.SUPABASE_ANON_KEY.indexOf("YOUR-ANON") > -1){
    configOk = false;
    return;
  }
  try{
    supabase = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
    configOk = true;
  }catch(e){
    console.error("Error creando cliente Supabase", e);
    configOk = false;
  }
}

// ---------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------
function uid(prefix){
  return (prefix||"id") + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2,8);
}
function escapeHtml(str){
  return String(str==null?"":str).replace(/[&<>"']/g, function(c){
    return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];
  });
}
function normalize(str){
  return String(str||"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"");
}
function fmtDate(iso){
  if(!iso) return "";
  var d = new Date(iso);
  return d.toLocaleDateString("es-PE",{day:"2-digit",month:"2-digit",year:"numeric"}) + " " +
         d.toLocaleTimeString("es-PE",{hour:"2-digit",minute:"2-digit"});
}
function toast(msg, kind, ms){
  var el = document.getElementById("toast");
  if(!el) return;
  el.textContent = msg;
  el.className = "toast show" + (kind ? " " + kind : "");
  clearTimeout(toast._t);
  toast._t = setTimeout(function(){ el.className = "toast"; }, ms || 2600);
}
function $(sel, ctx){ return (ctx||document).querySelector(sel); }

// ---------------------------------------------------------------------
// Estado en memoria (se llena y se refresca desde Supabase)
// ---------------------------------------------------------------------
var db = { usuarios:[], trimestres:[], cursos:[], inscripciones:[], asistencia:[] };

// Mapeo snake_case (Postgres) <-> camelCase (usado por las vistas)
var MAX_MAESTROS_CURSO = 2;
var MAX_MONITORES_CURSO = 2;
function rowToCurso(r){
  var monitores = (Array.isArray(r.monitores) && r.monitores.length) ? r.monitores.slice() : (r.monitor_dni ? [r.monitor_dni] : []);
  var maestros = Array.isArray(r.maestros) ? r.maestros.slice() : [];
  return {id:r.id, nombre:r.nombre, trimestreId:r.trimestre_id, maestrosDni:maestros, monitoresDni:monitores, bloqueado: !!r.bloqueado};
}
function cursoToRow(c){
  var maestros = (c.maestrosDni || []).filter(Boolean);
  var monitores = (c.monitoresDni || []).filter(Boolean);
  return {nombre:c.nombre, trimestre_id:c.trimestreId, maestros:maestros, monitores:monitores, monitor_dni:(monitores[0]||maestros[0]||null), bloqueado: !!c.bloqueado};
}
function maestrosDeCurso(c){ return (c && c.maestrosDni) ? c.maestrosDni : []; }
function soloMonitoresDeCurso(c){ return (c && c.monitoresDni) ? c.monitoresDni : []; }
// Equipo del curso = maestros + monitores (ambos tienen el mismo acceso a la vista Monitor)
function monitoresDeCurso(c){ return maestrosDeCurso(c).concat(soloMonitoresDeCurso(c)); }
function esMonitorDe(c, dni){ return monitoresDeCurso(c).indexOf(dni) > -1; }
// "Apellidos, Nombres" y orden alfabético (español, sin distinguir tildes/mayúsculas)
// Limpia datos pegados desde Excel/CSV: quita comillas y espacios sobrantes
function limpiarTexto(v){ return String(v||"").replace(/["'“”‘’`]/g,"").replace(/\s+/g," ").trim(); }
function limpiarDni(v){ return limpiarTexto(v).replace(/[^0-9A-Za-z]/g,""); }
function limpiarCelular(v){ return String(v||"").replace(/\D/g,""); }
function nombreLista(u){ return u.apellido + ", " + u.nombre; }
function compararPersonas(a, b){
  var o = {sensitivity:"base"};
  return a.apellido.localeCompare(b.apellido, "es", o) || a.nombre.localeCompare(b.nombre, "es", o);
}
function nombresDe(dnis){ return dnis.map(function(d){ var m=findUsuario(d); return m ? m.nombre+" "+m.apellido : ""; }).filter(Boolean).join(", "); }
function rowToInscripcion(r){
  return {
    id:r.id, dni:r.dni, cursoId:r.curso_id,
    trabajoFinal: r.trabajo_final!=null ? Number(r.trabajo_final) : 0,
    examenFinal: r.examen_final!=null ? Number(r.examen_final) : 0
  };
}
function rowToAsistencia(r){
  return {id:r.id, dni:r.dni, cursoId:r.curso_id, semana:r.semana, asistio:r.asistio, devocional:r.devocional, versiculo:!!r.versiculo, intercesion:r.intercesion, fecha:r.fecha};
}
function asistenciaToRow(a){
  return {dni:a.dni, curso_id:a.cursoId, semana:a.semana, asistio:!!a.asistio, devocional:!!a.devocional, versiculo:!!a.versiculo, intercesion:!!a.intercesion, fecha:a.fecha||null};
}

// Supabase devuelve como máximo 1000 filas por consulta. Para no perder registros (p. ej. la
// tabla de asistencia ya supera ese número), se leen TODAS las páginas con un orden estable.
var FILAS_POR_PAGINA = 1000;
async function selectTodo(tabla, orden){
  var consulta = function(desde, conteo){
    var q = conteo ? supabase.from(tabla).select("*", {count:"exact"}) : supabase.from(tabla).select("*");
    return q.order(orden, {ascending:true}).range(desde, desde + FILAS_POR_PAGINA - 1);
  };
  var primera = await consulta(0, true);
  if(primera.error) return primera;
  var filas = primera.data || [];
  if(filas.length < FILAS_POR_PAGINA) return {data:filas, error:null};
  var total = primera.count;
  if(total == null){
    // sin conteo: se sigue leyendo página por página hasta que venga una incompleta
    for(var desde = FILAS_POR_PAGINA; ; desde += FILAS_POR_PAGINA){
      var r = await consulta(desde, false);
      if(r.error) return r;
      filas = filas.concat(r.data || []);
      if(!r.data || r.data.length < FILAS_POR_PAGINA) break;
    }
    return {data:filas, error:null};
  }
  var inicios = [];
  for(var d = FILAS_POR_PAGINA; d < total; d += FILAS_POR_PAGINA) inicios.push(d);
  var resto = await Promise.all(inicios.map(function(i){ return consulta(i, false); }));
  for(var k=0; k<resto.length; k++){
    if(resto[k].error) return resto[k];
    filas = filas.concat(resto[k].data || []);
  }
  return {data:filas, error:null};
}

async function fetchAll(){
  var seqAsis = ++asisSeq;
  var res = await Promise.all([
    selectTodo("usuarios", "dni"),
    selectTodo("trimestres", "created_at"),
    selectTodo("cursos", "id"),
    selectTodo("inscripciones", "id"),
    selectTodo("asistencia", "id")
  ]);
  var errores = res.filter(function(r){ return r.error; });
  if(errores.length){
    console.error("Errores cargando datos de Supabase:", errores.map(function(e){return e.error;}));
    return false;
  }
  db.usuarios = res[0].data || [];
  db.trimestres = res[1].data || [];
  db.cursos = (res[2].data || []).map(rowToCurso).sort(function(a,b){ return a.nombre.localeCompare(b.nombre, "es", {sensitivity:"base", numeric:true}); });
  db.inscripciones = (res[3].data || []).map(rowToInscripcion);
  aplicarAsistenciaRemota(res[4].data, seqAsis);
  return true;
}

// ---------------------------------------------------------------------
// Asistencia: cambios locales protegidos mientras se guardan.
// Evita que una actualización en tiempo real (de otro usuario) pise lo que
// el monitor acaba de marcar y todavía no terminó de guardarse.
// ---------------------------------------------------------------------
var asisSeq = 0;
var pendAsis = {};   // clave -> {n:escrituras en curso, hasta:ts, vals:{campos locales}, borrado:bool}
function claveAsis(d, c, s){ return d + "|" + c + "|" + s; }
function aplicarAsistenciaRemota(filas, seq){
  if(seq !== asisSeq) return;   // llegó una consulta más nueva: se ignora esta
  var vistos = {};
  var rows = (filas || []).map(rowToAsistencia).filter(function(r){
    var k = claveAsis(r.dni, r.cursoId, r.semana);
    if(vistos[k]) return false;
    vistos[k] = true; return true;
  });
  var ahora = Date.now();
  var locales = {};
  db.asistencia.forEach(function(a){ locales[claveAsis(a.dni, a.cursoId, a.semana)] = a; });
  Object.keys(pendAsis).forEach(function(k){
    var p = pendAsis[k];
    if(p.n <= 0 && p.hasta <= ahora){ delete pendAsis[k]; return; }
    var idx = -1;
    for(var i=0; i<rows.length; i++){ if(claveAsis(rows[i].dni, rows[i].cursoId, rows[i].semana) === k){ idx = i; break; } }
    if(p.borrado){ if(idx > -1) rows.splice(idx, 1); return; }
    var loc = locales[k];
    var base = idx > -1 ? rows[idx] : (loc ? Object.assign({}, loc) : null);
    if(!base) return;
    Object.assign(base, p.vals);   // solo los campos que se cambiaron localmente
    if(idx > -1) rows[idx] = base; else rows.push(base);
  });
  db.asistencia = rows;
}
async function fetchAsistencia(){
  var seq = ++asisSeq;
  var r = await selectTodo("asistencia", "id");
  if(r.error){ console.error(r.error); return false; }
  aplicarAsistenciaRemota(r.data, seq);
  return true;
}

// Ayudantes genéricos de escritura
async function sbInsert(table, row){
  var r = await supabase.from(table).insert(row).select();
  if(r.error){ console.error(r.error); toast("Error guardando en la base de datos.", "err"); throw r.error; }
  return r.data;
}
async function sbUpdate(table, matchObj, patch){
  var q = supabase.from(table).update(patch);
  Object.keys(matchObj).forEach(function(k){ q = q.eq(k, matchObj[k]); });
  var r = await q.select();
  if(r.error){ console.error(r.error); toast("Error actualizando en la base de datos.", "err"); throw r.error; }
  return r.data;
}
async function sbDelete(table, matchObj){
  var q = supabase.from(table).delete();
  Object.keys(matchObj).forEach(function(k){ q = q.eq(k, matchObj[k]); });
  var r = await q;
  if(r.error){ console.error(r.error); toast("Error eliminando en la base de datos.", "err"); throw r.error; }
}
async function sbUpsert(table, row, onConflict){
  var r = await supabase.from(table).upsert(row, {onConflict:onConflict});
  if(r.error){ console.error(r.error); toast("No se pudo sincronizar el último cambio.", "err"); }
  return r.data;
}

// Helpers de consulta (idénticos a la versión local)
function findUsuario(dni){ return db.usuarios.find(function(u){ return u.dni === dni; }); }
function findCurso(id){ return db.cursos.find(function(c){ return c.id === id; }); }
function findTrimestre(id){ return db.trimestres.find(function(t){ return t.id === id; }); }
function cursosDeTrimestre(trimestreId){ return db.cursos.filter(function(c){ return c.trimestreId === trimestreId; }); }
function inscritosDeCurso(cursoId){
  return db.inscripciones.filter(function(i){ return i.cursoId === cursoId; })
    .map(function(i){ return findUsuario(i.dni); }).filter(Boolean);
}
function cursosDeAlumno(dni){
  var ids = db.inscripciones.filter(function(i){ return i.dni === dni; }).map(function(i){ return i.cursoId; });
  return db.cursos.filter(function(c){ return ids.indexOf(c.id) > -1; });
}
function cursosDeMonitor(dni){ return db.cursos.filter(function(c){ return esMonitorDe(c, dni); }); }
function getAsistencia(dni, cursoId, semana){
  return db.asistencia.find(function(a){ return a.dni===dni && a.cursoId===cursoId && a.semana===semana; });
}
// Actualiza en memoria de inmediato (UI ágil) y sincroniza con Supabase en segundo plano.
// Se envían SOLO los campos que cambiaron (no la fila completa): así, si otro maestro/monitor
// marca otra columna del mismo alumno al mismo tiempo, no se pisan entre sí.
var CAMPOS_ASIS = ["asistio","devocional","versiculo","intercesion","fecha"];
async function guardarAsistencia(row){
  for(var intento=0; intento<2; intento++){
    try{
      var r = await supabase.from("asistencia").upsert(row, {onConflict:"dni,curso_id,semana"});
      if(!r.error) return true;
      console.error(r.error);
    }catch(e){ console.error(e); }
    await new Promise(function(res){ setTimeout(res, 700); });
  }
  return false;
}
function pendienteAsis(key){
  return pendAsis[key] || (pendAsis[key] = {n:0, hasta:0, vals:{}, borrado:false});
}
function revertirAsistencia(key){
  var p = pendAsis[key];
  if(p){ p.vals = {}; p.borrado = false; p.hasta = 0; }
  fetchAsistencia().then(function(ok){ if(ok) refrescarPorAsistencia(); });
}
function upsertAsistenciaOptimista(dni, cursoId, semana, patch){
  var rec = getAsistencia(dni, cursoId, semana);
  if(!rec){
    rec = {id:uid("asis"), dni:dni, cursoId:cursoId, semana:semana, asistio:false, devocional:false, versiculo:false, intercesion:false, fecha:null};
    db.asistencia.push(rec);
  }
  Object.assign(rec, patch);
  var key = claveAsis(dni, cursoId, semana);
  var p = pendienteAsis(key);
  p.n++; p.borrado = false; Object.assign(p.vals, patch);
  var row = {dni:dni, curso_id:cursoId, semana:semana};
  CAMPOS_ASIS.forEach(function(f){
    if(f in patch) row[f] = (f === "fecha") ? (patch[f] || null) : !!patch[f];
  });
  guardarAsistencia(row).then(function(ok){
    p.n--; p.hasta = Date.now() + 3000;
    if(!ok){
      toast("No se pudo guardar el cambio. Revise su conexión y vuelva a marcarlo.", "err", 6000);
      revertirAsistencia(key);
    }
  });
  return rec;
}
function resetAsistenciaOptimista(dni, cursoId, semana){
  db.asistencia = db.asistencia.filter(function(a){ return !(a.dni===dni && a.cursoId===cursoId && a.semana===semana); });
  var key = claveAsis(dni, cursoId, semana);
  var p = pendienteAsis(key);
  p.n++; p.vals = {}; p.borrado = true;
  sbDelete("asistencia", {dni:dni, curso_id:cursoId, semana:semana}).then(function(){
    p.n--; p.hasta = Date.now() + 3000;
  }).catch(function(){
    p.n--; revertirAsistencia(key);
  });
}

// ---------------------------------------------------------------------
// Sesión / autenticación (local a este dispositivo)
// ---------------------------------------------------------------------
var session = { dni: null, vista: null };
function loadSession(){
  try{
    var raw = localStorage.getItem(SESSION_KEY);
    if(raw) session = JSON.parse(raw);
  }catch(e){ session = {dni:null, vista:null}; }
}
function saveSession(){ localStorage.setItem(SESSION_KEY, JSON.stringify(session)); }
function clearSession(){ session = {dni:null, vista:null}; localStorage.removeItem(SESSION_KEY); }
function currentUser(){ return session.dni ? findUsuario(session.dni) : null; }

// Una misma persona puede ser monitor de un curso y alumno de otro distinto
// (o viceversa) dentro del mismo trimestre. Esta función calcula qué vistas
// le corresponden según sus datos reales (no solo su rol de creación).
function vistasDisponibles(user){
  if(!user) return [];
  if(user.rol === "admin") return ["admin"];
  var esMonitor = user.rol === "monitor" || db.cursos.some(function(c){ return esMonitorDe(c, user.dni); });
  var esAlumno = user.rol === "estudiante" || db.inscripciones.some(function(i){ return i.dni === user.dni; });
  var vistas = [];
  if(esMonitor) vistas.push("monitor");
  if(esAlumno) vistas.push("estudiante");
  if(!vistas.length) vistas.push(user.rol === "monitor" ? "monitor" : "estudiante");
  return vistas;
}

function attemptLogin(dni, celular){
  dni = String(dni||"").trim();
  celular = String(celular||"").trim();
  var user = db.usuarios.find(function(u){ return u.dni === dni; });
  if(!user || user.celular !== celular || user.activo === false) return false;
  session.dni = user.dni;
  session.vista = null;
  saveSession();
  return true;
}
function logout(){ clearSession(); stopScanner(); route(); }

// Tras iniciar sesión (o al recargar la página), decide si hay que mostrar
// la app directamente o pedirle a la persona que elija con qué rol entrar.
function resolveVistaAndRoute(){
  var user = currentUser();
  if(!user){ route(); return; }
  var vistas = vistasDisponibles(user);
  if(vistas.length <= 1){
    session.vista = vistas[0] || null;
    saveSession();
    route();
    return;
  }
  if(session.vista && vistas.indexOf(session.vista) > -1){
    route();
  } else {
    showVistaSelector(user, vistas);
  }
}

function showVistaSelector(user, vistas){
  var opciones = vistas.map(function(v){
    return '<button type="button" class="btn-primary vista-option-btn" data-action="choose-vista" data-vista="'+v+'">Ingresar como '+ROLE_LABEL[v].toUpperCase()+'</button>';
  }).join("");

  var screen = document.getElementById("screen-vista-selector");
  screen.innerHTML =
    '<div class="login-wrap">' +
      logoSvg("login-logo") +
      '<h1 class="login-title">Escuela de Líderes</h1>' +
      '<p class="login-sub">Hola, '+escapeHtml(user.nombre)+'. Este trimestre participas en más de un rol.<br>¿Cómo deseas ingresar?</p>' +
      '<div class="login-card"><div class="vista-options">'+opciones+'</div></div>' +
    '</div>';
  showScreen("screen-vista-selector");
}

// ---------------------------------------------------------------------
// Código QR - generación
// ---------------------------------------------------------------------
function qrContentForDni(dni){ return QR_PREFIX + dni; }
function renderQrInto(container, dni){
  try{
    var qr = qrcode(0, "M");
    qr.addData(qrContentForDni(dni));
    qr.make();
    container.innerHTML = qr.createSvgTag({cellSize:4, margin:3, scalable:true});
  }catch(e){
    console.error("Error generando QR", e);
    container.innerHTML = "<p>No se pudo generar el código QR.</p>";
  }
}

// ---------------------------------------------------------------------
// Escáner de cámara (jsQR)
// ---------------------------------------------------------------------
var scannerState = { stream:null, raf:null, cooldownDni:null, cooldownUntil:0, cursoId:null, semana:null, modo:"asistencia" };

function startScanner(cursoId, semana, modo){
  scannerState.cursoId = cursoId;
  scannerState.semana = semana;
  scannerState.modo = modo || "asistencia";
  var video = document.getElementById("qr-video");
  var statusEl = document.getElementById("qr-scan-status");
  statusEl.textContent = "Activando cámara...";
  if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){
    statusEl.textContent = "Este navegador no permite acceso a la cámara.";
    return;
  }
  navigator.mediaDevices.getUserMedia({video:{facingMode:"environment"}})
    .then(function(stream){
      scannerState.stream = stream;
      video.srcObject = stream;
      video.setAttribute("playsinline", true);
      video.play();
      statusEl.textContent = "Apunte la cámara al código QR del alumno";
      scanLoop();
    })
    .catch(function(err){
      console.error(err);
      statusEl.textContent = "No se pudo acceder a la cámara: " + (err && err.message ? err.message : "permiso denegado.");
    });
}
function stopScanner(){
  if(scannerState.raf) cancelAnimationFrame(scannerState.raf);
  scannerState.raf = null;
  if(scannerState.stream){
    scannerState.stream.getTracks().forEach(function(t){ t.stop(); });
    scannerState.stream = null;
  }
  var video = document.getElementById("qr-video");
  if(video) video.srcObject = null;
}
function scanLoop(){
  var video = document.getElementById("qr-video");
  var canvas = document.getElementById("qr-canvas");
  if(!video || video.readyState !== video.HAVE_ENOUGH_DATA){
    scannerState.raf = requestAnimationFrame(scanLoop);
    return;
  }
  var ctx = canvas.getContext("2d", {willReadFrequently:true});
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  var imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  var code = jsQR(imgData.data, imgData.width, imgData.height, {inversionAttempts:"dontInvert"});
  if(code && code.data) handleScanResult(code.data);
  scannerState.raf = requestAnimationFrame(scanLoop);
}
function handleScanResult(text){
  var statusEl = document.getElementById("qr-scan-status");
  if(text.indexOf(QR_PREFIX) !== 0){ statusEl.textContent = "Código QR no reconocido."; return; }
  var dni = text.slice(QR_PREFIX.length);
  var now = Date.now();
  if(scannerState.cooldownDni === dni && now < scannerState.cooldownUntil) return;
  scannerState.cooldownDni = dni;
  scannerState.cooldownUntil = now + 2500;

  var user = findUsuario(dni);
  var cursoId = scannerState.cursoId, semana = scannerState.semana, modo = scannerState.modo;
  if(!user){
    statusEl.textContent = "DNI " + dni + " no está registrado en el sistema.";
    toast("Alumno no encontrado.", "err");
    return;
  }

  if(modo === "intercesion"){
    if(cursoId){
      // Curso específico seleccionado.
      var inscritoUno = db.inscripciones.some(function(i){ return i.dni===dni && i.cursoId===cursoId; });
      if(!inscritoUno){
        statusEl.textContent = user.nombre + " " + user.apellido + " no está inscrito en este curso.";
        toast("Alumno no inscrito en el curso seleccionado.", "err");
        return;
      }
      upsertAsistenciaOptimista(dni, cursoId, semana, {intercesion:true});
      statusEl.textContent = "\u2713 Intercesión registrada: " + user.nombre + " " + user.apellido;
      toast("Intercesión registrada: " + user.nombre + " " + user.apellido, "ok");
    } else {
      // "Todos los cursos": se registra en cada curso en el que el alumno esté
      // inscrito dentro del trimestre activo de Intercesión.
      var trimestreActivo = adminIntercesionState.trimestreId;
      var cursosDelAlumno = cursosDeAlumno(dni).filter(function(c){ return c.trimestreId === trimestreActivo; });
      if(!cursosDelAlumno.length){
        statusEl.textContent = user.nombre + " " + user.apellido + " no está inscrito en ningún curso de este trimestre.";
        toast("Alumno no inscrito en este trimestre.", "err");
        return;
      }
      cursosDelAlumno.forEach(function(c){ upsertAsistenciaOptimista(dni, c.id, semana, {intercesion:true}); });
      statusEl.textContent = "\u2713 Intercesión registrada: " + user.nombre + " " + user.apellido + " (" + cursosDelAlumno.length + " curso" + (cursosDelAlumno.length===1?"":"s") + ")";
      toast("Intercesión registrada: " + user.nombre + " " + user.apellido, "ok");
    }
    renderAdminIntercesionTable();
  } else {
    var inscritoAsis = db.inscripciones.some(function(i){ return i.dni===dni && i.cursoId===cursoId; });
    if(!inscritoAsis){
      statusEl.textContent = user.nombre + " " + user.apellido + " no está inscrito en este curso.";
      toast("Alumno no inscrito en el curso seleccionado.", "err");
      return;
    }
    var cursoAsis = findCurso(cursoId);
    if(cursoAsis && cursoAsis.bloqueado){
      statusEl.textContent = "Este curso está bloqueado. No se puede registrar asistencia.";
      toast("Curso bloqueado.", "err");
      return;
    }
    upsertAsistenciaOptimista(dni, cursoId, semana, {asistio:true, fecha:new Date().toISOString()});
    statusEl.textContent = "\u2713 Asistencia registrada: " + user.nombre + " " + user.apellido;
    toast("Asistencia registrada: " + user.nombre + " " + user.apellido, "ok");
    if(monitorViewState.cursoId === cursoId) renderMonitorTable();
  }
}

// ---------------------------------------------------------------------
// Modal genérico
// ---------------------------------------------------------------------
function openModal(html){
  var host = document.getElementById("modal-host");
  host.innerHTML = html;
  host.classList.remove("hidden");
}
function closeModal(){
  stopScanner();
  var host = document.getElementById("modal-host");
  host.innerHTML = "";
  host.classList.add("hidden");
}
function modalShell(title, bodyHtml, footHtml, extraClass){
  return (
    '<div class="modal-overlay" data-action="overlay-close">' +
      '<div class="modal-box ' + (extraClass||"") + '" data-stop>' +
        '<div class="modal-head"><h3>' + escapeHtml(title) + '</h3>' +
          '<button class="modal-close" data-action="close-modal">&times;</button></div>' +
        '<div class="modal-body">' + bodyHtml + '</div>' +
        (footHtml ? '<div class="modal-foot">' + footHtml + '</div>' : '') +
      '</div>' +
    '</div>'
  );
}
function openQrScanModal(cursoId, semana, modo){
  var curso = findCurso(cursoId);
  var esInterc = modo === "intercesion";
  var subtitulo = curso ? curso.nombre : (esInterc ? "Todos los cursos" : "");
  var html = modalShell(
    esInterc ? "Escanear QR de intercesión" : "Escanear QR de asistencia",
    '<p style="margin-top:0;color:var(--ink-soft);font-size:.88rem">' +
      escapeHtml(subtitulo) + ' &middot; Semana ' + semana + '</p>' +
      '<video id="qr-video" autoplay muted></video>' +
      '<canvas id="qr-canvas" class="hidden"></canvas>' +
      '<div class="qr-scan-status" id="qr-scan-status">Preparando cámara...</div>',
    '<button class="btn secondary" data-action="close-modal">Cerrar</button>'
  );
  openModal(html);
  startScanner(cursoId, semana, modo);
}
function openQrShowModal(dni){
  var user = findUsuario(dni);
  var html = modalShell(
    "Mi código QR de asistencia",
    '<div class="qr-display">' +
      '<div id="qr-holder"></div>' +
      '<div class="qr-name">' + escapeHtml(user.nombre + " " + user.apellido) + '</div>' +
      '<div class="qr-dni">DNI: ' + escapeHtml(user.dni) + '</div>' +
      '<p style="text-align:center;color:var(--ink-soft);font-size:.85rem;margin:0">' +
      'Muestre este código al monitor para registrar su asistencia.</p>' +
    '</div>',
    '<button class="btn secondary" data-action="close-modal">Cerrar</button>'
  );
  openModal(html);
  renderQrInto(document.getElementById("qr-holder"), dni);
}

// ---------------------------------------------------------------------
// Encabezado común
// ---------------------------------------------------------------------
function logoSvg(cls){
  return '<img src="logo.png" alt="Agua Viva"'+(cls?' class="'+cls+'"':'')+'>';
}
function iconCamera(){
  return '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2l1-2h7l1 2h2A1.5 1.5 0 0 1 20 8.5v9A1.5 1.5 0 0 1 18.5 19h-13A1.5 1.5 0 0 1 4 17.5v-9Z" stroke="currentColor" stroke-width="1.6"/><circle cx="12" cy="12.5" r="3.4" stroke="currentColor" stroke-width="1.6"/></svg>';
}
function iconQr(){
  return '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="3" y="3" width="7" height="7" rx="1" stroke="currentColor" stroke-width="1.6"/><rect x="14" y="3" width="7" height="7" rx="1" stroke="currentColor" stroke-width="1.6"/><rect x="3" y="14" width="7" height="7" rx="1" stroke="currentColor" stroke-width="1.6"/><path d="M14 14h3v3h-3zM20 14v3M14 20h3M20 20v.01" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
}
function iconLogout(){
  return '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M9 4H6.5A1.5 1.5 0 0 0 5 5.5v13A1.5 1.5 0 0 0 6.5 20H9M16 16l4-4-4-4M20 12H9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}
function iconSwitch(){
  return '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M7 7h11l-3-3M17 17H6l3 3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

var ROLE_LABEL = {admin:"Administrador", monitor:"Monitor", estudiante:"Alumno"};

function renderHeader(user, vista, vistas){
  vista = vista || user.rol;
  vistas = vistas || [vista];
  var actionBtn = "";
  if(vista === "monitor"){
    actionBtn = '<button class="pill-btn" data-action="open-scan-picker">' + iconCamera() + ' Escanear QR Asistencia</button>';
  } else if(vista === "estudiante"){
    actionBtn = '<button class="pill-btn" data-action="show-my-qr">' + iconQr() + ' Ver Código QR Asistencia</button>';
  }
  var welcome = vista === "estudiante"
    ? '<div class="welcome">Bienvenido, ' + escapeHtml(user.nombre) + '</div>'
    : '<div class="welcome">' + escapeHtml(user.nombre + " " + user.apellido) + '</div>';
  var switchBtn = vistas.length > 1
    ? '<button class="pill-btn ghost" data-action="switch-vista">' + iconSwitch() + ' Cambiar vista</button>'
    : '';
  return (
    '<header class="app-header">' +
      '<div class="htitle">' +
        '<div class="logo-chip">' + logoSvg() + '</div>' +
        '<div>' +
          '<h1>Comunidad Cristiana Agua Viva Surco</h1>' +
          '<div class="sede">Sede: Surco</div>' +
          welcome +
        '</div>' +
      '</div>' +
      '<div class="header-actions">' +
        '<span class="role-badge">' + ROLE_LABEL[vista] + '</span>' +
        actionBtn +
        switchBtn +
        '<button class="pill-btn ghost" data-action="logout">' + iconLogout() + ' Salir</button>' +
      '</div>' +
    '</header>'
  );
}

// ---------------------------------------------------------------------
// VISTA MONITOR
// ---------------------------------------------------------------------
var monitorViewState = { trimestreId:null, cursoId:null, semana:1, q:"" };

function renderMonitorView(user){
  var trimestres = db.trimestres;
  if(!monitorViewState.trimestreId && trimestres.length) monitorViewState.trimestreId = trimestres[0].id;

  var misCursos = cursosDeMonitor(user.dni).filter(function(c){ return c.trimestreId === monitorViewState.trimestreId; });
  if(!misCursos.some(function(c){ return c.id === monitorViewState.cursoId; })){
    monitorViewState.cursoId = misCursos.length ? misCursos[0].id : null;
  }

  var html = '<div class="toolbar">' +
    '<div class="field"><label>Trimestre</label><select id="sel-trimestre">' +
      trimestres.map(function(t){
        return '<option value="'+t.id+'" '+(t.id===monitorViewState.trimestreId?"selected":"")+'>'+escapeHtml(t.nombre)+'</option>';
      }).join("") +
    '</select></div>';

  if(misCursos.length > 1){
    html += '<div class="field"><label>Curso asignado</label><select id="sel-curso-monitor">' +
      misCursos.map(function(c){
        return '<option value="'+c.id+'" '+(c.id===monitorViewState.cursoId?"selected":"")+'>'+escapeHtml(c.nombre)+'</option>';
      }).join("") +
    '</select></div>';
  }

  html += '<div class="field grow"><label>Buscar alumno</label>' +
    '<input type="text" id="inp-buscar-monitor" placeholder="Nombre o apellido..." value="'+escapeHtml(monitorViewState.q)+'"></div>' +
  '</div>';

  html += '<div id="monitor-content"></div>';

  document.getElementById("app-body").innerHTML = html;

  $("#sel-trimestre").addEventListener("change", function(e){
    monitorViewState.trimestreId = e.target.value;
    monitorViewState.cursoId = null;
    renderMonitorView(user);
  });
  var selCurso = document.getElementById("sel-curso-monitor");
  if(selCurso) selCurso.addEventListener("change", function(e){
    monitorViewState.cursoId = e.target.value;
    renderMonitorTable();
  });
  document.getElementById("inp-buscar-monitor").addEventListener("input", function(e){
    monitorViewState.q = e.target.value;
    renderMonitorTable();
  });

  renderMonitorTable();
}

// ---------------------------------------------------------------------
// Cálculo de notas finales (asistencia 1pt, devocional 2pts, intercesión 3pts)
// ---------------------------------------------------------------------
function redondear2(n){ return Math.round(n*100)/100; }
function calcularTotalesSemanas(dni, cursoId){
  var totalAsis=0, totalDevo=0, totalVers=0, totalInter=0;
  for(var w=1; w<=TOTAL_SEMANAS; w++){
    var r = getAsistencia(dni, cursoId, w);
    if(r && r.asistio) totalAsis++;
    if(r && r.devocional) totalDevo++;
    if(r && r.versiculo) totalVers++;
    if(r && r.intercesion) totalInter++;
  }
  return {totalAsis:totalAsis, totalDevo:totalDevo, totalVers:totalVers, totalInter:totalInter};
}
// Cada componente (asistencia, devocional, versículo, intercesión) vale 2.222 por semana (máx. ~20).
// NOTA ESCUELA = promedio(asistencia, trabajo final, examen final).
// PROMEDIO FINAL = promedio(asistencia, devocional, versículo, intercesión, trabajo final, examen final).
// Cursos sin Trabajo Final: Nota Escuela = promedio de Asistencia y Examen Final.
function cursoSinTrabajo(cursoId){
  var c = findCurso(cursoId);
  if(!c) return false;
  var n = normalize(c.nombre).replace(/\s+/g," ").trim();
  return n === "discipulado 1" || n === "discipulado 1 next";
}
function calcularNotaFinal(dni, cursoId){
  var t = calcularTotalesSemanas(dni, cursoId);
  var notaAsis = redondear2(t.totalAsis*PUNTOS_POR_SEMANA);
  var notaDevo = redondear2(t.totalDevo*PUNTOS_POR_SEMANA);
  var notaVers = redondear2(t.totalVers*PUNTOS_POR_SEMANA);
  var notaInter = redondear2(t.totalInter*PUNTOS_POR_SEMANA);
  var insc = db.inscripciones.find(function(i){ return i.dni===dni && i.cursoId===cursoId; });
  var trabajo = insc ? Number(insc.trabajoFinal||0) : 0;
  var examen = insc ? Number(insc.examenFinal||0) : 0;
  var sinTrab = cursoSinTrabajo(cursoId);
  var notaEscuela, promedio, sinCalificar, cumpleMinimos, aprobado;
  var cumpleAsistencia = t.totalAsis >= MIN_CLASES_APROBAR;
  if(sinTrab){
    notaEscuela = redondear2((notaAsis + examen) / 2);
    promedio = redondear2((notaAsis + notaDevo + notaVers + notaInter + trabajo + examen) / 6);
    sinCalificar = examen <= 0;
    aprobado = !sinCalificar && cumpleAsistencia && examen >= NOTA_MINIMA_TRABAJO_EXAMEN;
  }else{
    notaEscuela = redondear2((notaAsis + trabajo + examen) / 3);
    promedio = redondear2((notaAsis + notaDevo + notaVers + notaInter + trabajo + examen) / 6);
    // Valor 0 en Trabajo/Examen = sin calificar.
    sinCalificar = trabajo <= 0 || examen <= 0;
    cumpleMinimos = trabajo >= NOTA_MINIMA_TRABAJO_EXAMEN && examen >= NOTA_MINIMA_TRABAJO_EXAMEN;
    aprobado = !sinCalificar && cumpleAsistencia && cumpleMinimos && notaEscuela >= NOTA_MINIMA_APROBATORIA;
  }
  return {
    totalAsis:t.totalAsis, totalDevo:t.totalDevo, totalVers:t.totalVers, totalInter:t.totalInter,
    notaAsis:notaAsis, notaDevo:notaDevo, notaVers:notaVers, notaInter:notaInter,
    notaEscuela:notaEscuela, trabajo:trabajo, examen:examen, promedio:promedio,
    sinCalificar:sinCalificar, aprobado:aprobado
  };
}

function equipoCursoHtml(curso){
  var maes = nombresDe(maestrosDeCurso(curso)) || "—";
  var mons = nombresDe(soloMonitoresDeCurso(curso)) || "—";
  return '<p style="margin:-6px 0 14px;color:var(--ink-soft);font-size:.88rem;line-height:1.6">' +
    '<b>Maestros:</b> '+escapeHtml(maes)+'<br><b>Monitores:</b> '+escapeHtml(mons)+'</p>';
}

function renderMonitorTable(){
  var host = document.getElementById("monitor-content");
  if(!host) return;
  var cursoId = monitorViewState.cursoId;
  if(!cursoId){
    host.innerHTML = '<div class="card"><div class="empty"><p>No tiene un curso asignado como monitor en este trimestre.</p></div></div>';
    return;
  }
  var curso = findCurso(cursoId);
  var todosInscritos = inscritosDeCurso(cursoId).sort(function(a,b){
    return compararPersonas(a, b);
  });
  var q = normalize(monitorViewState.q);
  var alumnos = q ? todosInscritos.filter(function(a){ return normalize(a.nombre+" "+a.apellido).indexOf(q) > -1; }) : todosInscritos;
  var semana = monitorViewState.semana;

  var weekTabs = "";
  for(var w=1; w<=TOTAL_SEMANAS; w++){
    var anyDone = todosInscritos.some(function(a){ var r=getAsistencia(a.dni,cursoId,w); return r && (r.asistio||r.devocional||r.versiculo||r.intercesion); });
    weekTabs += '<button class="week-tab '+(semana===w?"active":"")+' '+(anyDone?"done":"")+'" data-action="set-semana" data-semana="'+w+'">Semana '+w+'</button>';
  }
  weekTabs += '<button class="week-tab '+(semana==="final"?"active":"")+'" data-action="set-semana" data-semana="final">Promedio Final</button>';

  var avisoBloqueo = curso.bloqueado ? '<p class="hint-text" style="color:var(--warn);font-weight:700;margin-top:0">Este curso fue bloqueado por el administrador. No se pueden registrar ni modificar asistencias.</p>' : '';

  var bodyHtml = semana === "final"
    ? renderPromedioFinalHtml(cursoId, todosInscritos, curso)
    : renderSemanaHtml(cursoId, alumnos, todosInscritos, semana, curso, q);

  host.innerHTML =
    '<div class="card">' +
      '<h2>'+escapeHtml(curso.nombre)+(curso.bloqueado?' <span class="badge-warn">Bloqueado</span>':'')+'</h2>' +
      equipoCursoHtml(curso) +
      avisoBloqueo +
      '<div class="week-tabs">'+weekTabs+'</div>' +
      bodyHtml +
    '</div>';
}

function renderSemanaHtml(cursoId, alumnos, todosInscritos, semana, curso, q){
  var rows = alumnos.map(function(a){
    var r = getAsistencia(a.dni, cursoId, semana) || {asistio:false, devocional:false, versiculo:false, intercesion:false, fecha:null};
    var dis = curso.bloqueado ? "disabled" : "";
    return '<tr>' +
      '<td><strong>'+escapeHtml(nombreLista(a))+'</strong><br><span style="color:var(--ink-soft);font-size:.78rem">DNI '+escapeHtml(a.dni)+' - Celular: '+escapeHtml(a.celular||"—")+'</span></td>' +
      '<td class="chk-cell"><input type="checkbox" class="chk" data-action="toggle" data-dni="'+escapeHtml(a.dni)+'" data-campo="asistio" '+(r.asistio?"checked":"")+' '+dis+'></td>' +
      '<td class="chk-cell"><input type="checkbox" class="chk" data-action="toggle" data-dni="'+escapeHtml(a.dni)+'" data-campo="devocional" '+(r.devocional?"checked":"")+' '+dis+'></td>' +
      '<td class="chk-cell"><input type="checkbox" class="chk" data-action="toggle" data-dni="'+escapeHtml(a.dni)+'" data-campo="versiculo" '+(r.versiculo?"checked":"")+' '+dis+'></td>' +
      '<td class="chk-cell"><input type="checkbox" class="chk" data-action="toggle" data-dni="'+escapeHtml(a.dni)+'" data-campo="intercesion" '+(r.intercesion?"checked":"")+' '+dis+'></td>' +
      '<td style="font-size:.78rem;color:var(--ink-soft)">'+(r.fecha?fmtDate(r.fecha):'&mdash;')+'</td>' +
      '<td><button class="btn small danger" data-action="reset-semana" data-dni="'+escapeHtml(a.dni)+'" '+dis+'>Restablecer</button></td>' +
    '</tr>';
  }).join("");

  var totalInscritos = todosInscritos.length;
  var presentesSemana = todosInscritos.filter(function(a){ var r=getAsistencia(a.dni,cursoId,semana); return r && r.asistio; }).length;
  var devocionalSemana = todosInscritos.filter(function(a){ var r=getAsistencia(a.dni,cursoId,semana); return r && r.devocional; }).length;
  var versiculoSemana = todosInscritos.filter(function(a){ var r=getAsistencia(a.dni,cursoId,semana); return r && r.versiculo; }).length;
  var intercesionSemana = todosInscritos.filter(function(a){ var r=getAsistencia(a.dni,cursoId,semana); return r && r.intercesion; }).length;

  return '<div class="stat-row compact">' +
      '<div class="stat"><div class="num">'+totalInscritos+'</div><div class="lbl">Inscritos</div></div>' +
      '<div class="stat"><div class="num">'+presentesSemana+'</div><div class="lbl">Presentes semana '+semana+'</div></div>' +
      '<div class="stat"><div class="num">'+devocionalSemana+'</div><div class="lbl">Devocional semana '+semana+'</div></div>' +
      '<div class="stat"><div class="num">'+versiculoSemana+'</div><div class="lbl">Versículo semana '+semana+'</div></div>' +
      '<div class="stat"><div class="num">'+intercesionSemana+'</div><div class="lbl">Intercesión semana '+semana+'</div></div>' +
    '</div>' +
    (alumnos.length ?
      '<div class="table-wrap"><table><thead><tr><th>Alumno</th><th>Asistencia</th><th>Devocional</th><th>Versículo</th><th>Intercesión</th><th>Registrado</th><th></th></tr></thead><tbody>'+rows+'</tbody></table></div>'
      : '<div class="empty"><p>No se encontraron alumnos inscritos'+(q?" con ese criterio":"")+'.</p></div>');
}

function renderPromedioFinalHtml(cursoId, todosInscritos, curso){
  var datos = todosInscritos.map(function(a){ return {alumno:a, notas: calcularNotaFinal(a.dni, cursoId)}; });
  var ranking = datos.slice().sort(function(x,y){ return y.notas.promedio - x.notas.promedio; });
  var top3 = ranking.slice(0,3);
  var medallas = ["\u{1F947}","\u{1F948}","\u{1F949}"];

  var top3Html = top3.length ?
    '<div class="card" style="background:linear-gradient(135deg,#fff8e6,#ffffff);border:1.5px solid #eddca0;margin-bottom:18px">' +
      '<h3 style="margin-top:0">Top 3 del curso — Reconocimiento</h3>' +
      '<div class="stat-row compact">' +
        top3.map(function(d,i){
          return '<div class="stat"><div class="num">'+medallas[i]+'</div><div class="lbl">'+escapeHtml(d.alumno.nombre+" "+d.alumno.apellido)+'<br>'+d.notas.promedio.toFixed(2)+' / 20</div></div>';
        }).join("") +
      '</div>' +
    '</div>' : '';

  var dis = curso.bloqueado ? "disabled" : "";
  var sinTrab = cursoSinTrabajo(cursoId);
  var filtroEstado = monitorViewState.estadoFinal || "";
  function claveEstado(d){ return d.notas.sinCalificar ? "falta" : (d.notas.aprobado ? "aprobado" : "desaprobado"); }
  var datosVista = filtroEstado ? datos.filter(function(d){ return claveEstado(d) === filtroEstado; }) : datos;
  var rows = datosVista.map(function(d){
    var estado = d.notas.sinCalificar
      ? '<span class="badge-muted">Falta calificar</span>'
      : (d.notas.aprobado ? '<span class="badge-ok">Aprobado</span>' : '<span class="badge-warn">Desaprobado</span>');
    function celda(nota, cant){ return '<td>'+nota.toFixed(2)+' <span style="color:var(--ink-soft);font-size:.72rem">('+cant+')</span></td>'; }
    return '<tr>' +
      '<td><strong>'+escapeHtml(nombreLista(d.alumno))+'</strong></td>' +
      celda(d.notas.notaAsis, d.notas.totalAsis) +
      celda(d.notas.notaDevo, d.notas.totalDevo) +
      celda(d.notas.notaVers, d.notas.totalVers) +
      celda(d.notas.notaInter, d.notas.totalInter) +
      '<td><strong>'+d.notas.notaEscuela.toFixed(2)+'</strong></td>' +
      '<td><input type="number" class="nota-input" min="0" max="20" step="0.5" value="'+d.notas.trabajo+'" data-action="set-nota" data-campo="trabajoFinal" data-dni="'+escapeHtml(d.alumno.dni)+'" '+dis+'></td>' +
      '<td><input type="number" class="nota-input" min="0" max="20" step="0.5" value="'+d.notas.examen+'" data-action="set-nota" data-campo="examenFinal" data-dni="'+escapeHtml(d.alumno.dni)+'" '+dis+'></td>' +
      '<td><strong>'+d.notas.promedio.toFixed(2)+'</strong></td>' +
      '<td>'+estado+'</td>' +
    '</tr>';
  }).join("");

  var conteoEstado = {"":datos.length, aprobado:0, desaprobado:0, falta:0};
  datos.forEach(function(d){ conteoEstado[claveEstado(d)]++; });
  function nn(n){ return (n<10?"0":"")+n; }
  var botonesIE = '<div class="btn-row" style="margin-bottom:14px;align-items:center">' +
      '<button class="btn secondary" data-action="importar-notas"'+(curso.bloqueado?' disabled':'')+'>\u2B06 Importar</button>' +
      '<button class="btn secondary" data-action="exportar-asistencia">\u2B07 Exportar</button>' +
      '<input type="file" id="file-importar-notas" accept=".xlsx,.xls,.csv" style="display:none">' +
      '<div style="display:flex;flex-direction:row;align-items:center;gap:8px;margin-left:6px"><label for="filtro-estado-final" style="margin:0;font-weight:700;font-size:.78rem;text-transform:uppercase;color:var(--lav-deep,#4a3a8a)">Estado</label>' +
        '<select id="filtro-estado-final" style="width:auto;min-width:160px;padding:9px 12px;border:1.5px solid var(--line,#d9d2f0);border-radius:12px;background:#f4f1fd;font:inherit;color:inherit">' +
          [["","Todos"],["aprobado","Aprobado"],["desaprobado","Desaprobado"],["falta","Falta calificar"]].map(function(o){
            return '<option value="'+o[0]+'" '+(o[0]===filtroEstado?"selected":"")+'>'+o[1]+' ('+nn(conteoEstado[o[0]])+')</option>';
          }).join("") +
        '</select></div>' +
    '</div>';

  return top3Html + botonesIE +
    '<p class="hint-text" style="margin-top:0">Asistencia, Devocional, Versículo e Intercesión: cada semana vale '+PUNTOS_POR_SEMANA+' (entre paréntesis, semanas cumplidas). '+
    (sinTrab
      ? '<b>Nota Escuela</b> = promedio de Asistencia y Examen Final. <b>Promedio Final</b> = promedio de Asistencia, Devocional, Versículo, Intercesión, Trabajo Final y Examen Final. Para aprobar: asistir a mínimo '+MIN_CLASES_APROBAR+' clases y tener mínimo '+NOTA_MINIMA_TRABAJO_EXAMEN+' en Examen Final. El Top 3 se calcula con el Promedio Final.'
      : '<b>Nota Escuela</b> = promedio de Asistencia, Trabajo Final y Examen Final. <b>Promedio Final</b> = promedio de Asistencia, Devocional, Versículo, Intercesión, Trabajo Final y Examen Final. Para aprobar: asistir a mínimo '+MIN_CLASES_APROBAR+' clases, tener mínimo '+NOTA_MINIMA_TRABAJO_EXAMEN+' en Trabajo Final y Examen Final, y Nota Escuela de '+NOTA_MINIMA_APROBATORIA+' o más. El Top 3 se calcula con el Promedio Final.') +
    '</p>' +
    (datosVista.length ?
      '<div class="table-wrap"><table><thead><tr><th>Alumno</th><th>Asistencia</th><th>Devocional</th><th>Versículo</th><th>Intercesión</th><th>Nota Escuela</th><th>Trabajo Final</th><th>Examen Final</th><th>Promedio Final</th><th>Estado</th></tr></thead><tbody>'+rows+'</tbody></table></div>'
      : '<div class="empty"><p>'+(datos.length ? 'Ningún alumno con este estado.' : 'No hay alumnos inscritos en este curso.')+'</p></div>');
}

// ---------------------------------------------------------------------
// VISTA ALUMNO
// ---------------------------------------------------------------------
var alumnoViewState = { trimestreId:null, cursoId:null };

function renderAlumnoView(user){
  var trimestres = db.trimestres;
  if(!alumnoViewState.trimestreId && trimestres.length) alumnoViewState.trimestreId = trimestres[0].id;

  var misCursos = cursosDeAlumno(user.dni).filter(function(c){ return c.trimestreId === alumnoViewState.trimestreId; });
  if(!misCursos.some(function(c){ return c.id === alumnoViewState.cursoId; })){
    alumnoViewState.cursoId = misCursos.length ? misCursos[0].id : null;
  }

  var html = '<div class="toolbar">' +
    '<div class="field"><label>Trimestre</label><select id="sel-trimestre-al">' +
      trimestres.map(function(t){
        return '<option value="'+t.id+'" '+(t.id===alumnoViewState.trimestreId?"selected":"")+'>'+escapeHtml(t.nombre)+'</option>';
      }).join("") +
    '</select></div>';
  if(misCursos.length > 1){
    html += '<div class="field"><label>Curso</label><select id="sel-curso-al">' +
      misCursos.map(function(c){
        return '<option value="'+c.id+'" '+(c.id===alumnoViewState.cursoId?"selected":"")+'>'+escapeHtml(c.nombre)+'</option>';
      }).join("") +
    '</select></div>';
  }
  html += '</div><div id="alumno-content"></div>';

  document.getElementById("app-body").innerHTML = html;

  $("#sel-trimestre-al").addEventListener("change", function(e){
    alumnoViewState.trimestreId = e.target.value;
    alumnoViewState.cursoId = null;
    renderAlumnoView(user);
  });
  var selCurso = document.getElementById("sel-curso-al");
  if(selCurso) selCurso.addEventListener("change", function(e){
    alumnoViewState.cursoId = e.target.value;
    renderAlumnoContent(user);
  });

  renderAlumnoContent(user);
}

function renderAlumnoContent(user){
  var host = document.getElementById("alumno-content");
  var cursoId = alumnoViewState.cursoId;
  if(!cursoId){
    host.innerHTML = '<div class="card"><div class="empty"><p>No está inscrito en ningún curso durante este trimestre.</p></div></div>';
    return;
  }
  var curso = findCurso(cursoId);
  var equipoHtml = equipoCursoHtml(curso);

  var semanasAsis=0, semanasDevo=0, semanasVers=0, semanasInter=0;
  var rowsHtml = "";
  for(var w=1; w<=TOTAL_SEMANAS; w++){
    var r = getAsistencia(user.dni, cursoId, w);
    var asis = r ? r.asistio : false;
    var devo = r ? r.devocional : false;
    var vers = r ? !!r.versiculo : false;
    var inter = r ? r.intercesion : false;
    if(asis) semanasAsis++;
    if(devo) semanasDevo++;
    if(vers) semanasVers++;
    if(inter) semanasInter++;
    rowsHtml += '<tr>' +
      '<td><strong>Semana '+w+'</strong></td>' +
      '<td>'+badge(asis)+'</td>' +
      '<td>'+badge(devo)+'</td>' +
      '<td>'+badge(vers)+'</td>' +
      '<td>'+badge(inter)+'</td>' +
      '<td style="font-size:.78rem;color:var(--ink-soft)">'+(r&&r.fecha?fmtDate(r.fecha):'&mdash;')+'</td>' +
    '</tr>';
  }
  function badge(v){ return v ? '<span class="badge-ok">Sí</span>' : '<span class="badge-warn">Pendiente</span>'; }

  var notas = calcularNotaFinal(user.dni, cursoId);
  var estadoHtml = notas.sinCalificar
    ? '<span class="badge-muted" style="font-size:.85rem;padding:6px 14px">'+(cursoSinTrabajo(cursoId) ? 'Examen Final pendiente' : 'Trabajo Final y/o Examen Final pendientes')+' de calificar</span>'
    : (notas.aprobado
        ? '<span class="badge-ok" style="font-size:.9rem;padding:6px 16px">Aprobado</span>'
        : '<span class="badge-warn" style="font-size:.9rem;padding:6px 16px">Desaprobado</span>');

  host.innerHTML =
    '<div class="card">' +
      '<h2>'+escapeHtml(curso.nombre)+'</h2>' +
      equipoHtml +
      '<div class="stat-row">' +
        '<div class="stat"><div class="num">'+semanasAsis+'/'+TOTAL_SEMANAS+'</div><div class="lbl">Asistencia</div></div>' +
        '<div class="stat"><div class="num">'+semanasDevo+'/'+TOTAL_SEMANAS+'</div><div class="lbl">Devocional</div></div>' +
        '<div class="stat"><div class="num">'+semanasVers+'/'+TOTAL_SEMANAS+'</div><div class="lbl">Versículo</div></div>' +
        '<div class="stat"><div class="num">'+semanasInter+'/'+TOTAL_SEMANAS+'</div><div class="lbl">Intercesión</div></div>' +
      '</div>' +
    '</div>' +
    '<div class="card">' +
      '<h3 style="margin-top:0">Notas finales</h3>' +
      '<div class="stat-row">' +
        '<div class="stat"><div class="num">'+notas.trabajo.toFixed(1)+'</div><div class="lbl">Trabajo Final</div></div>' +
        '<div class="stat"><div class="num">'+notas.examen.toFixed(1)+'</div><div class="lbl">Examen Final</div></div>' +
        '<div class="stat"><div class="num">'+notas.notaEscuela.toFixed(2)+'</div><div class="lbl">Nota Escuela</div></div>' +
      '</div>' +
      '<div style="text-align:center;margin-top:6px">'+estadoHtml+'</div>' +
      '<p class="hint-text" style="text-align:center;margin-bottom:0">Para aprobar: asistir a mínimo '+MIN_CLASES_APROBAR+' clases y obtener mínimo '+NOTA_MINIMA_TRABAJO_EXAMEN+(cursoSinTrabajo(cursoId) ? ' en Examen Final.' : ' en Trabajo Final y Examen Final.')+'</p>' +
    '</div>' +
    '<div class="card">' +
      '<h3>Avance semana a semana</h3>' +
      '<div class="table-wrap"><table><thead><tr><th>Semana</th><th>Asistencia</th><th>Devocional</th><th>Versículo</th><th>Intercesión</th><th>Registrado</th></tr></thead><tbody>'+rowsHtml+'</tbody></table></div>' +
    '</div>';
}

// ---------------------------------------------------------------------
// VISTA ADMINISTRADOR
// ---------------------------------------------------------------------
var adminViewState = {
  tab:"dashboard",
  dashTrimestre:"",
  dashSemana:null,
  filtroCursosTrimestre:"",
  filtroAlumnosTrimestre:"",
  filtroAlumnosCurso:"",
  filtroAlumnosBuscar:"",
  filtroMonitoresBuscar:"",
  filtroMonitoresTrimestre:"",
  masivoInscTrimestre:""
};
var adminIntercesionState = { trimestreId:null, cursoId:null, semana:1, q:"" };

function countLabel(n, singular, plural){ return n + " " + (n===1?singular:plural); }

function renderAdminView(user){
  var tabs = [
    ["dashboard","Dashboard"],
    ["cursos","Cursos"],
    ["alumnos","Alumnos"],
    ["monitores","Monitores"],
    ["trimestres","Trimestres"],
    ["intercesion","Intercesión"],
    ["masivo","Carga masiva"]
  ];
  var html = '<div class="tabs-nav">' + tabs.map(function(t){
    return '<button class="tab-btn '+(adminViewState.tab===t[0]?"active":"")+'" data-action="admin-tab" data-tab="'+t[0]+'">'+t[1]+'</button>';
  }).join("") + '</div><div id="admin-content"></div>';
  document.getElementById("app-body").innerHTML = html;
  renderAdminTab();
}

function renderAdminTab(){
  var host = document.getElementById("admin-content");
  switch(adminViewState.tab){
    case "dashboard": return renderAdminDashboard(host);
    case "cursos": return renderAdminCursos(host);
    case "alumnos": return renderAdminPersonas(host, "estudiante");
    case "monitores": return renderAdminPersonas(host, "monitor");
    case "trimestres": return renderAdminTrimestres(host);
    case "intercesion": return renderAdminIntercesion(host);
    case "masivo": return renderAdminMasivo(host);
  }
}

function renderAdminCursos(host){
  var filtroTrimestre = adminViewState.filtroCursosTrimestre;
  var cursosFiltrados = db.cursos.filter(function(c){
    return !filtroTrimestre || c.trimestreId === filtroTrimestre;
  });

  var rows = cursosFiltrados.map(function(c){
    var t = findTrimestre(c.trimestreId);
    var maesTxt = nombresDe(maestrosDeCurso(c));
    var monsTxt = nombresDe(soloMonitoresDeCurso(c));
    var n = inscritosDeCurso(c.id).length;
    var badgeBloqueo = c.bloqueado ? ' <span class="badge-warn">Bloqueado</span>' : '';
    return '<tr>' +
      '<td><strong>'+escapeHtml(c.nombre)+'</strong>'+badgeBloqueo+'</td>' +
      '<td>'+escapeHtml(t?t.nombre:"—")+'</td>' +
      '<td>'+escapeHtml(maesTxt||"Sin asignar")+'</td>' +
      '<td>'+escapeHtml(monsTxt||"Sin asignar")+'</td>' +
      '<td>'+n+'</td>' +
      '<td class="btn-row">' +
        '<button class="btn small secondary" data-action="edit-curso" data-id="'+c.id+'">Editar</button>' +
        '<button class="btn small danger" data-action="del-curso" data-id="'+c.id+'">Eliminar</button>' +
        '<button class="btn small '+(c.bloqueado?"secondary":"ghost")+'" data-action="toggle-bloqueo-curso" data-id="'+c.id+'">'+(c.bloqueado?"Desbloquear":"Bloquear")+'</button>' +
      '</td>' +
    '</tr>';
  }).join("");

  var opcionesTrimestre = '<option value="">Todos los trimestres</option>' + db.trimestres.map(function(t){
    return '<option value="'+t.id+'" '+(t.id===filtroTrimestre?"selected":"")+'>'+escapeHtml(t.nombre)+'</option>';
  }).join("");

  host.innerHTML =
    '<div class="card">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">' +
        '<h2 style="margin:0">Cursos <span class="badge-muted">'+countLabel(cursosFiltrados.length,"curso","cursos")+'</span></h2>' +
      '</div>' +
      '<div class="toolbar" style="margin-top:14px;margin-bottom:0;justify-content:space-between">' +
        '<div class="field"><label>Trimestre</label><select id="filtro-cursos-trimestre">'+opcionesTrimestre+'</select></div>' +
        '<button class="btn" data-action="new-curso">+ Nuevo curso</button>' +
      '</div>' +
      (cursosFiltrados.length ?
        '<div class="table-wrap" style="margin-top:16px"><table><thead><tr><th>Curso</th><th>Trimestre</th><th>Maestros</th><th>Monitores</th><th>Inscritos</th><th></th></tr></thead><tbody>'+rows+'</tbody></table></div>'
        : '<div class="empty"><p>No hay cursos para este filtro.</p></div>') +
    '</div>';

  $("#filtro-cursos-trimestre").addEventListener("change", function(e){
    adminViewState.filtroCursosTrimestre = e.target.value;
    renderAdminTab();
  });
}

function renderAdminPersonas(host, rol){
  var esAlumno = rol==="estudiante";
  var filtroTrimestre = esAlumno ? adminViewState.filtroAlumnosTrimestre : adminViewState.filtroMonitoresTrimestre;
  var filtroCurso = esAlumno ? adminViewState.filtroAlumnosCurso : "";

  var cursosParaFiltro = filtroTrimestre ? cursosDeTrimestre(filtroTrimestre) : db.cursos;
  // Si el curso elegido ya no pertenece al trimestre filtrado, se descarta.
  if(esAlumno && filtroCurso && !cursosParaFiltro.some(function(c){ return c.id===filtroCurso; })){
    filtroCurso = "";
    adminViewState.filtroAlumnosCurso = "";
  }

  var opcionesTrimestre = '<option value="">Todos los trimestres</option>' + db.trimestres.map(function(t){
    return '<option value="'+t.id+'" '+(t.id===filtroTrimestre?"selected":"")+'>'+escapeHtml(t.nombre)+'</option>';
  }).join("");
  var opcionesCurso = '<option value="">Todos los cursos</option>' + cursosParaFiltro.map(function(c){
    return '<option value="'+c.id+'" '+(c.id===filtroCurso?"selected":"")+'>'+escapeHtml(c.nombre)+'</option>';
  }).join("");

  var filtrosHtml = '<div style="display:flex;gap:14px;flex-wrap:wrap;align-items:flex-end">' +
    '<div class="field"><label>Trimestre</label><select id="filtro-personas-trimestre">'+opcionesTrimestre+'</select></div>' +
    (esAlumno ? '<div class="field"><label>Curso</label><select id="filtro-personas-curso">'+opcionesCurso+'</select></div>' : '') +
    '<div class="field"><label>Buscar '+(esAlumno?"alumno":"monitor")+'</label><input type="text" id="filtro-personas-buscar" placeholder="Nombre o apellido..." value="'+escapeHtml(esAlumno ? adminViewState.filtroAlumnosBuscar : adminViewState.filtroMonitoresBuscar)+'"></div>' +
  '</div>';

  host.innerHTML =
    '<div class="card">' +
      '<div id="personas-header" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px"></div>' +
      '<div class="toolbar" style="margin-top:14px;margin-bottom:0;justify-content:space-between">' +
        filtrosHtml +
        '<button class="btn" data-action="new-persona" data-rol="'+rol+'">+ Nuevo '+(esAlumno?"alumno":"monitor")+'</button>' +
      '</div>' +
      '<div id="personas-content"></div>' +
    '</div>';

  $("#filtro-personas-trimestre").addEventListener("change", function(e){
    if(esAlumno){
      adminViewState.filtroAlumnosTrimestre = e.target.value;
      adminViewState.filtroAlumnosCurso = "";
    } else {
      adminViewState.filtroMonitoresTrimestre = e.target.value;
    }
    renderAdminTab();
  });
  var selCurso = document.getElementById("filtro-personas-curso");
  if(selCurso) selCurso.addEventListener("change", function(e){
    adminViewState.filtroAlumnosCurso = e.target.value;
    renderAdminPersonasContent(rol);
  });
  var inpBuscar = document.getElementById("filtro-personas-buscar");
  if(inpBuscar) inpBuscar.addEventListener("input", function(e){
    if(esAlumno) adminViewState.filtroAlumnosBuscar = e.target.value;
    else adminViewState.filtroMonitoresBuscar = e.target.value;
    renderAdminPersonasContent(rol);
  });

  renderAdminPersonasContent(rol);
}

function renderAdminPersonasContent(rol){
  var titulo = rol==="estudiante" ? "Alumnos" : "Monitores";
  var esAlumno = rol==="estudiante";
  var filtroTrimestre = esAlumno ? adminViewState.filtroAlumnosTrimestre : adminViewState.filtroMonitoresTrimestre;
  var filtroCurso = esAlumno ? adminViewState.filtroAlumnosCurso : "";
  var textoBusqueda = normalize(esAlumno ? adminViewState.filtroAlumnosBuscar : adminViewState.filtroMonitoresBuscar);

  // Una persona aparece en esta lista si su rol base coincide, O si además de su rol
  // base tiene inscripciones (como alumno) o cursos asignados (como monitor) — esto
  // cubre el caso de alguien que es monitor de un curso y alumno de otro distinto.
  var lista = db.usuarios.filter(function(u){
    if(u.rol === "admin") return false;
    var tieneRolBase = u.rol === rol;
    var tieneCapacidad = esAlumno ? cursosDeAlumno(u.dni).length > 0 : cursosDeMonitor(u.dni).length > 0;
    return tieneRolBase || tieneCapacidad;
  }).filter(function(u){
    var cursosPersona = esAlumno ? cursosDeAlumno(u.dni) : cursosDeMonitor(u.dni);
    if(filtroCurso) return cursosPersona.some(function(c){ return c.id===filtroCurso; });
    if(filtroTrimestre) return cursosPersona.some(function(c){ return c.trimestreId===filtroTrimestre; });
    return true;
  }).filter(function(u){
    if(!textoBusqueda) return true;
    return normalize(u.nombre+" "+u.apellido).indexOf(textoBusqueda) > -1;
  }).sort(compararPersonas);

  var rows = lista.map(function(u){
    var cursosTodos = esAlumno ? cursosDeAlumno(u.dni) : cursosDeMonitor(u.dni);
    // La columna "Cursos" solo debe reflejar el curso del trimestre (y curso) activos en el filtro.
    var cursosMostrados = cursosTodos;
    if(filtroCurso) cursosMostrados = cursosTodos.filter(function(c){ return c.id===filtroCurso; });
    else if(filtroTrimestre) cursosMostrados = cursosTodos.filter(function(c){ return c.trimestreId===filtroTrimestre; });
    var cursosTxt = cursosMostrados.map(function(c){ return escapeHtml(c.nombre); }).join(", ") || "—";
    var otroRol = esAlumno ? (cursosDeMonitor(u.dni).length>0) : (cursosDeAlumno(u.dni).length>0);
    var badgeDual = otroRol ? ' <span class="badge-muted">también '+(esAlumno?"monitor":"alumno")+'</span>' : '';
    return '<tr>' +
      '<td><strong>'+escapeHtml(nombreLista(u))+'</strong>'+badgeDual+'</td>' +
      '<td>'+escapeHtml(u.dni)+'</td>' +
      '<td>'+escapeHtml(u.celular)+'</td>' +
      '<td style="font-size:.82rem">'+cursosTxt+'</td>' +
      '<td class="btn-row">' +
        '<button class="btn small secondary" data-action="edit-persona" data-dni="'+escapeHtml(u.dni)+'" data-rol="'+rol+'">Editar</button>' +
        '<button class="btn small danger" data-action="del-persona" data-dni="'+escapeHtml(u.dni)+'">Eliminar</button>' +
      '</td>' +
    '</tr>';
  }).join("");

  document.getElementById("personas-header").innerHTML =
    '<h2 style="margin:0">'+titulo+' <span class="badge-muted">'+countLabel(lista.length, esAlumno?"alumno":"monitor", esAlumno?"alumnos":"monitores")+'</span></h2>';

  document.getElementById("personas-content").innerHTML = lista.length ?
    '<div class="table-wrap" style="margin-top:16px"><table><thead><tr><th>Nombre</th><th>DNI (usuario)</th><th>Celular (clave)</th><th>Cursos</th><th></th></tr></thead><tbody>'+rows+'</tbody></table></div>'
    : '<div class="empty" style="margin-top:16px"><p>No hay '+(esAlumno?"alumnos":"monitores")+' para este filtro.</p></div>';
}

function renderAdminTrimestres(host){
  var rows = db.trimestres.map(function(t){
    var n = cursosDeTrimestre(t.id).length;
    return '<tr><td><strong>'+escapeHtml(t.nombre)+'</strong></td><td>'+n+'</td>' +
      '<td class="btn-row"><button class="btn small danger" data-action="del-trimestre" data-id="'+t.id+'">Eliminar</button></td></tr>';
  }).join("");
  host.innerHTML =
    '<div class="card">' +
      '<h2>Nuevo trimestre</h2>' +
      '<div class="toolbar" style="margin-bottom:0">' +
        '<div class="field grow"><label>Nombre del trimestre</label><input type="text" id="inp-nuevo-trimestre" placeholder="Ej. 2027 - I Trimestre"></div>' +
        '<button class="btn" data-action="add-trimestre">Agregar</button>' +
      '</div>' +
    '</div>' +
    '<div class="card">' +
      '<h2>Trimestres</h2>' +
      (db.trimestres.length ?
        '<div class="table-wrap"><table><thead><tr><th>Trimestre</th><th>Cursos</th><th></th></tr></thead><tbody>'+rows+'</tbody></table></div>'
        : '<div class="empty"><p>No hay trimestres registrados.</p></div>') +
    '</div>';
}

function renderAdminIntercesion(host){
  var trimestres = db.trimestres;
  if(!adminIntercesionState.trimestreId && trimestres.length) adminIntercesionState.trimestreId = trimestres[0].id;

  var cursosTrim = cursosDeTrimestre(adminIntercesionState.trimestreId);
  // null = aún no se eligió nada en este trimestre -> por defecto el primer curso.
  // "" = la persona eligió explícitamente "Todos los cursos" -> se respeta.
  if(adminIntercesionState.cursoId === null){
    adminIntercesionState.cursoId = cursosTrim.length ? cursosTrim[0].id : "";
  } else if(adminIntercesionState.cursoId !== "" && !cursosTrim.some(function(c){ return c.id === adminIntercesionState.cursoId; })){
    adminIntercesionState.cursoId = cursosTrim.length ? cursosTrim[0].id : "";
  }

  var opcionesTrimestre = trimestres.map(function(t){
    return '<option value="'+t.id+'" '+(t.id===adminIntercesionState.trimestreId?"selected":"")+'>'+escapeHtml(t.nombre)+'</option>';
  }).join("");
  var opcionesCurso = '<option value="" '+(adminIntercesionState.cursoId===""?"selected":"")+'>Todos los cursos</option>' + cursosTrim.map(function(c){
    return '<option value="'+c.id+'" '+(c.id===adminIntercesionState.cursoId?"selected":"")+'>'+escapeHtml(c.nombre)+'</option>';
  }).join("");

  host.innerHTML =
    '<div class="card">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">' +
        '<h2 style="margin:0">Intercesión</h2>' +
        '<button class="btn" data-action="open-scan-picker-intercesion">Escanear QR Intercesión</button>' +
      '</div>' +
      '<div class="toolbar" style="margin-top:14px">' +
        '<div class="field"><label>Trimestre</label><select id="ic-trimestre">'+opcionesTrimestre+'</select></div>' +
        (cursosTrim.length ? '<div class="field"><label>Curso</label><select id="ic-curso">'+opcionesCurso+'</select></div>' : '') +
        '<div class="field grow"><label>Buscar alumno</label><input type="text" id="ic-buscar" placeholder="Nombre o apellido..." value="'+escapeHtml(adminIntercesionState.q)+'"></div>' +
      '</div>' +
      '<div id="ic-content"></div>' +
    '</div>';

  $("#ic-trimestre").addEventListener("change", function(e){
    adminIntercesionState.trimestreId = e.target.value;
    adminIntercesionState.cursoId = null;
    renderAdminTab();
  });
  var selCurso = document.getElementById("ic-curso");
  if(selCurso) selCurso.addEventListener("change", function(e){
    adminIntercesionState.cursoId = e.target.value;
    renderAdminIntercesionTable();
  });
  document.getElementById("ic-buscar").addEventListener("input", function(e){
    adminIntercesionState.q = e.target.value;
    renderAdminIntercesionTable();
  });

  renderAdminIntercesionTable();
}

function renderAdminIntercesionTable(){
  var host = document.getElementById("ic-content");
  if(!host) return;
  var cursoId = adminIntercesionState.cursoId;
  var cursosTrim = cursosDeTrimestre(adminIntercesionState.trimestreId);
  if(!cursosTrim.length){
    host.innerHTML = '<div class="empty"><p>No hay cursos en el trimestre seleccionado.</p></div>';
    return;
  }
  var cursosTabla = cursoId ? cursosTrim.filter(function(c){ return c.id===cursoId; }) : cursosTrim;
  var semana = adminIntercesionState.semana;
  var q = normalize(adminIntercesionState.q);

  // Cada fila es un par alumno+curso (un alumno puede aparecer varias veces si
  // está inscrito en más de un curso y se eligió "Todos los cursos").
  var filas = [];
  cursosTabla.forEach(function(curso){
    inscritosDeCurso(curso.id).forEach(function(a){ filas.push({alumno:a, curso:curso}); });
  });
  if(q){
    filas = filas.filter(function(f){ return normalize(f.alumno.nombre+" "+f.alumno.apellido).indexOf(q) > -1; });
  }
  filas.sort(function(x,y){
    var byName = compararPersonas(x.alumno, y.alumno);
    return byName !== 0 ? byName : x.curso.nombre.localeCompare(y.curso.nombre);
  });

  var weekTabs = "";
  for(var w=1; w<=TOTAL_SEMANAS; w++){
    var anyDone = filas.some(function(f){ var r=getAsistencia(f.alumno.dni,f.curso.id,w); return r && r.intercesion; });
    weekTabs += '<button class="week-tab '+(w===semana?"active":"")+' '+(anyDone?"done":"")+'" data-action="set-semana-ic" data-semana="'+w+'">Semana '+w+'</button>';
  }

  var mostrarColumnaCurso = !cursoId;
  var rows = filas.map(function(f){
    var r = getAsistencia(f.alumno.dni, f.curso.id, semana) || {intercesion:false, fecha:null};
    return '<tr>' +
      '<td><strong>'+escapeHtml(nombreLista(f.alumno))+'</strong><br><span style="color:var(--ink-soft);font-size:.78rem">DNI '+escapeHtml(f.alumno.dni)+'</span></td>' +
      (mostrarColumnaCurso ? '<td style="font-size:.82rem">'+escapeHtml(f.curso.nombre)+'</td>' : '') +
      '<td class="chk-cell"><input type="checkbox" class="chk" data-action="toggle-interc" data-dni="'+escapeHtml(f.alumno.dni)+'" data-curso="'+f.curso.id+'" '+(r.intercesion?"checked":"")+'></td>' +
      '<td><button class="btn small danger" data-action="reset-semana-interc" data-dni="'+escapeHtml(f.alumno.dni)+'" data-curso="'+f.curso.id+'">Restablecer</button></td>' +
    '</tr>';
  }).join("");

  var totalInscritos = filas.length;
  var totalInterc = filas.filter(function(f){ var r=getAsistencia(f.alumno.dni,f.curso.id,semana); return r && r.intercesion; }).length;
  var avisoTodos = !cursoId ? '<p class="hint-text" style="margin-top:0">Con "Todos los cursos" seleccionado, cada QR escaneado registra intercesión en todos los cursos en los que el alumno esté inscrito este trimestre.</p>' : '';

  host.innerHTML =
    avisoTodos +
    '<div class="stat-row">' +
      '<div class="stat"><div class="num">'+totalInscritos+'</div><div class="lbl">'+(mostrarColumnaCurso?"Inscripciones":"Inscritos")+'</div></div>' +
      '<div class="stat"><div class="num">'+totalInterc+'</div><div class="lbl">Con intercesión semana '+semana+'</div></div>' +
    '</div>' +
    '<div class="week-tabs">'+weekTabs+'</div>' +
    (filas.length ?
      '<div class="table-wrap"><table><thead><tr><th>Alumno</th>'+(mostrarColumnaCurso?'<th>Curso</th>':'')+'<th>Intercesión</th><th></th></tr></thead><tbody>'+rows+'</tbody></table></div>'
      : '<div class="empty"><p>No se encontraron alumnos inscritos'+(q?" con ese criterio":"")+'.</p></div>');
}

// ---------------------------------------------------------------------
// DASHBOARD: avance semanal de cada curso (ordenado de mayor a menor)
// ---------------------------------------------------------------------
function datosSemanaCurso(curso, semana){
  var ins = inscritosDeCurso(curso.id);
  var semanas = [];
  if(semana === "all"){ for(var w=1; w<=TOTAL_SEMANAS; w++) semanas.push(w); } else semanas.push(semana);
  var d = {inscritos:ins.length, asis:0, devo:0, vers:0, inter:0};
  ins.forEach(function(a){
    semanas.forEach(function(w){
      var r = getAsistencia(a.dni, curso.id, w);
      if(!r) return;
      if(r.asistio) d.asis++;
      if(r.devocional) d.devo++;
      if(r.versiculo) d.vers++;
      if(r.intercesion) d.inter++;
    });
  });
  d.total = d.asis + d.devo + d.vers + d.inter;
  d.max = ins.length * 4 * semanas.length;
  d.pct = d.max ? Math.round(d.total / d.max * 100) : 0;
  return d;
}
function celdaConteo(n, base){
  var pct = base ? Math.round(n / base * 100) : 0;
  return '<td class="dash-num"><strong>'+n+'</strong> <span class="dash-pct">'+pct+'%</span></td>';
}

// Los cursos virtuales no se incluyen en gráficos ni reportes del Dashboard
function esCursoVirtual(c){ return normalize(c.nombre).indexOf("virtual") > -1; }
function titulo(t){ t = String(t||"").trim().toLowerCase(); return t.charAt(0).toUpperCase() + t.slice(1); }
// "Carmen Rosa" + "Chavez Cervantes" -> "Carmen Chavez"
function nombreCorto(dni){
  var u = findUsuario(dni);
  if(!u) return "";
  var n = String(u.nombre||"").trim().split(/\s+/)[0], a = String(u.apellido||"").trim().split(/\s+/)[0];
  return (titulo(n) + " " + titulo(a)).trim();
}
function nombresCortos(dnis){ return dnis.map(nombreCorto).filter(Boolean).join(", "); }

function fmtPct(n){ return (Math.round(n*10)/10) + "%"; }

// Asistencia por curso: alumnos, asistentes por clase (1-9), promedio y "nunca asistió".
// Promedio = suma de asistencias de las clases dictadas / (alumnos x clases dictadas).
// Una clase se considera dictada si el curso tiene al menos 1 asistencia registrada en esa semana.
function datosAsistenciaCurso(curso){
  var ins = inscritosDeCurso(curso.id);
  var porClase = [], clasesVan = 0, suma = 0;
  for(var w=1; w<=TOTAL_SEMANAS; w++){
    var n = ins.filter(function(a){ var r = getAsistencia(a.dni, curso.id, w); return r && r.asistio; }).length;
    porClase.push(n);
    if(n > 0){ clasesVan++; suma += n; }
  }
  var nunca = ins.filter(function(a){
    for(var w=1; w<=TOTAL_SEMANAS; w++){ var r = getAsistencia(a.dni, curso.id, w); if(r && r.asistio) return false; }
    return true;
  }).length;
  var promedio = (ins.length && clasesVan) ? suma / (ins.length * clasesVan) * 100 : 0;
  return {curso:curso, alumnos:ins.length, porClase:porClase, clasesVan:clasesVan, suma:suma, promedio:promedio, nunca:nunca};
}

function renderAdminDashboard(host){
  var trimestres = db.trimestres;
  if(!adminViewState.dashTrimestre && trimestres.length) adminViewState.dashTrimestre = trimestres[0].id;
  var cursos = cursosDeTrimestre(adminViewState.dashTrimestre).filter(function(c){ return !esCursoVirtual(c); });

  // Semana por defecto: la última con registros en este trimestre
  if(adminViewState.dashSemana === null){
    var ultima = 1;
    for(var w=1; w<=TOTAL_SEMANAS; w++){
      var hay = db.asistencia.some(function(a){
        return a.semana === w && (a.asistio||a.devocional||a.versiculo||a.intercesion) && cursos.some(function(c){ return c.id === a.cursoId; });
      });
      if(hay) ultima = w;
    }
    adminViewState.dashSemana = ultima;
  }
  var sem = adminViewState.dashSemana;
  var esAcum = sem === "all";

  var filas = cursos.map(function(c){ return {curso:c, d:datosSemanaCurso(c, sem)}; }).sort(function(x,y){
    return (y.d.total - x.d.total) || (y.d.asis - x.d.asis) || x.curso.nombre.localeCompare(y.curso.nombre, "es", {sensitivity:"base"});
  });

  var tot = {inscritos:0, asis:0, devo:0, vers:0, inter:0};
  filas.forEach(function(f){ tot.inscritos += f.d.inscritos; tot.asis += f.d.asis; tot.devo += f.d.devo; tot.vers += f.d.vers; tot.inter += f.d.inter; });

  var opTrim = trimestres.map(function(t){
    return '<option value="'+t.id+'" '+(t.id===adminViewState.dashTrimestre?"selected":"")+'>'+escapeHtml(t.nombre)+'</option>';
  }).join("");
  var opSem = "";
  for(var i=1; i<=TOTAL_SEMANAS; i++) opSem += '<option value="'+i+'" '+(sem===i?"selected":"")+'>Semana '+i+'</option>';
  opSem += '<option value="all" '+(esAcum?"selected":"")+'>Acumulado (semanas 1-'+TOTAL_SEMANAS+')</option>';

  var etiqueta = esAcum ? "acumulado" : "semana "+sem;
  var filasHtml = filas.map(function(f, idx){
    var d = f.d, base = esAcum ? d.inscritos*TOTAL_SEMANAS : d.inscritos;
    return '<tr>' +
      '<td><span class="rank'+(idx<3?" top":"")+'">'+(idx+1)+'</span></td>' +
      '<td><strong>'+escapeHtml(f.curso.nombre)+'</strong></td>' +
      '<td class="dash-num">'+d.inscritos+'</td>' +
      celdaConteo(d.asis, base) + celdaConteo(d.devo, base) + celdaConteo(d.vers, base) + celdaConteo(d.inter, base) +
      '<td class="dash-num"><strong>'+d.total+'</strong></td>' +
      '<td style="min-width:110px"><div class="progress-bar"><div style="width:'+d.pct+'%"></div></div><span class="dash-pct">'+d.pct+'%</span></td>' +
    '</tr>';
  }).join("");

  // Detalle semana a semana de cada curso (mismo orden)
  var detalle = filas.map(function(f){
    var rowsSem = "", acum = {asis:0, devo:0, vers:0, inter:0};
    for(var w=1; w<=TOTAL_SEMANAS; w++){
      var dw = datosSemanaCurso(f.curso, w);
      acum.asis += dw.asis; acum.devo += dw.devo; acum.vers += dw.vers; acum.inter += dw.inter;
      rowsSem += '<tr'+(!esAcum && w===sem?' class="dash-sel"':'')+'><td><strong>Semana '+w+'</strong></td><td class="dash-num">'+dw.asis+'</td><td class="dash-num">'+dw.devo+'</td><td class="dash-num">'+dw.vers+'</td><td class="dash-num">'+dw.inter+'</td></tr>';
    }
    rowsSem += '<tr class="dash-total"><td><strong>Total</strong></td><td class="dash-num">'+acum.asis+'</td><td class="dash-num">'+acum.devo+'</td><td class="dash-num">'+acum.vers+'</td><td class="dash-num">'+acum.inter+'</td></tr>';
    return '<details class="dash-detail"><summary><strong>'+escapeHtml(f.curso.nombre)+'</strong> <span class="dash-pct">'+f.d.inscritos+' inscritos</span></summary>' +
      '<div class="table-wrap"><table><thead><tr><th>Semana</th><th>Asistieron</th><th>Devocionales</th><th>Versículos</th><th>Intercesiones</th></tr></thead><tbody>'+rowsSem+'</tbody></table></div></details>';
  }).join("");

  // ---- Asistencia de cursos presenciales (gráfico + tabla), ordenados de mayor a menor promedio ----
  var asis = cursos.map(datosAsistenciaCurso).sort(function(x,y){
    return (y.promedio - x.promedio) || (y.alumnos - x.alumnos) || x.curso.nombre.localeCompare(y.curso.nombre, "es", {sensitivity:"base"});
  });
  var gSuma = 0, gBase = 0, gAlumnos = 0, gNunca = 0, gClase = [0,0,0,0,0,0,0,0,0];
  asis.forEach(function(f){
    gSuma += f.suma; gBase += f.alumnos * f.clasesVan; gAlumnos += f.alumnos; gNunca += f.nunca;
    f.porClase.forEach(function(n, i){ gClase[i] += n; });
  });
  var gProm = gBase ? gSuma / gBase * 100 : 0;
  var trimNombre = findTrimestre(adminViewState.dashTrimestre);

  // ---- Aprobados por curso (gráfico + tabla), ordenados de mayor a menor % de aprobados ----
  var apro = cursos.map(function(c){
    var ins = inscritosDeCurso(c.id);
    var n = ins.filter(function(a){ return calcularNotaFinal(a.dni, c.id).aprobado; }).length;
    return {curso:c, alumnos:ins.length, aprobados:n, pct: ins.length ? n/ins.length*100 : 0};
  }).sort(function(x,y){
    return (y.pct - x.pct) || (y.aprobados - x.aprobados) || x.curso.nombre.localeCompare(y.curso.nombre, "es", {sensitivity:"base"});
  });
  var aAlumnos = 0, aAprob = 0;
  apro.forEach(function(f){ aAlumnos += f.alumnos; aAprob += f.aprobados; });
  var aPct = aAlumnos ? aAprob/aAlumnos*100 : 0;
  var barrasApro = apro.map(function(f){
    return '<div class="bar-row"><div class="bar-label" title="'+escapeHtml(f.curso.nombre)+'">'+escapeHtml(f.curso.nombre)+'</div>' +
      '<div class="bar-track"><div class="bar-fill" style="width:'+Math.min(100, f.pct)+'%"></div></div>' +
      '<div class="bar-val">'+fmtPct(f.pct)+'</div></div>';
  }).join("");
  var filasApro = apro.map(function(f){
    var maes = nombresCortos(maestrosDeCurso(f.curso)), mons = nombresCortos(soloMonitoresDeCurso(f.curso));
    return '<tr><td><strong>'+escapeHtml(f.curso.nombre)+'</strong></td>' +
      '<td class="dash-equipo">'+(escapeHtml(maes)||'<span class="dash-pct">&ndash;</span>')+'</td>' +
      '<td class="dash-equipo">'+(escapeHtml(mons)||'<span class="dash-pct">&ndash;</span>')+'</td>' +
      '<td class="dash-num">'+f.alumnos+'</td><td class="dash-num">'+f.aprobados+'</td>' +
      '<td class="dash-num"><strong>'+fmtPct(f.pct)+'</strong></td></tr>';
  }).join("");
  var filaTotalApro = '<tr class="dash-total"><td><strong>Total</strong></td><td></td><td></td><td class="dash-num"><strong>'+aAlumnos+'</strong></td>' +
    '<td class="dash-num"><strong>'+aAprob+'</strong></td><td class="dash-num"><strong>'+fmtPct(aPct)+'</strong></td></tr>';

  var barras = asis.map(function(f){
    return '<div class="bar-row"><div class="bar-label" title="'+escapeHtml(f.curso.nombre)+'">'+escapeHtml(f.curso.nombre)+'</div>' +
      '<div class="bar-track"><div class="bar-fill" style="width:'+Math.min(100, f.promedio)+'%"></div></div>' +
      '<div class="bar-val">'+fmtPct(f.promedio)+'</div></div>';
  }).join("");

  var filasAsis = asis.map(function(f){
    var celdas = f.porClase.map(function(n){ return '<td class="dash-num">'+(n>0?n:'<span class="dash-pct">&ndash;</span>')+'</td>'; }).join("");
    var maes = nombresCortos(maestrosDeCurso(f.curso)), mons = nombresCortos(soloMonitoresDeCurso(f.curso));
    return '<tr><td><strong>'+escapeHtml(f.curso.nombre)+'</strong></td>' +
      '<td class="dash-equipo">'+(escapeHtml(maes)||'<span class="dash-pct">&ndash;</span>')+'</td>' +
      '<td class="dash-equipo">'+(escapeHtml(mons)||'<span class="dash-pct">&ndash;</span>')+'</td>' +
      '<td class="dash-num">'+f.alumnos+'</td>' + celdas +
      '<td class="dash-num"><strong>'+fmtPct(f.promedio)+'</strong></td>' +
      '<td class="dash-num">'+(f.nunca>0?'<span class="badge-warn">'+f.nunca+'</span>':'0')+'</td></tr>';
  }).join("");
  var filaTotal = '<tr class="dash-total"><td><strong>Total</strong></td><td></td><td></td><td class="dash-num"><strong>'+gAlumnos+'</strong></td>' +
    gClase.map(function(n){ return '<td class="dash-num"><strong>'+(n>0?n:'&ndash;')+'</strong></td>'; }).join("") +
    '<td class="dash-num"><strong>'+fmtPct(gProm)+'</strong></td><td class="dash-num"><strong>'+gNunca+'</strong></td></tr>';
  var cabClases = ""; for(var k=1; k<=TOTAL_SEMANAS; k++) cabClases += '<th>Clase '+k+'</th>';

  host.innerHTML =
    '<div class="card">' +
      '<h2 style="margin:0">Dashboard Monitoreo de los Cursos Presenciales <span class="badge-muted">'+countLabel(filas.length,"curso","cursos")+'</span></h2>' +
      '<p class="hint-text" style="margin:6px 0 0">Trimestre: <strong>'+escapeHtml(trimNombre ? trimNombre.nombre : "—")+'</strong>. Para cambiar de trimestre o semana use los filtros más abajo.</p>' +
    '</div>' +
    (filas.length ?
      '<div class="card">' +
        '<h3 style="margin-top:0">Promedio de Aprobados por Curso (%) <span class="badge-muted">General: '+fmtPct(aPct)+'</span></h3>' +
        '<div class="bar-chart">'+barrasApro+
          '<div class="bar-row bar-axis"><div></div><div class="bar-ticks"><span>0%</span><span>25%</span><span>50%</span><span>75%</span><span>100%</span></div><div></div></div>' +
        '</div>' +
      '</div>' +
      '<div class="card">' +
        '<h3 style="margin-top:0">Cursos Aprobados Presenciales</h3>' +
        '<div class="table-wrap"><table class="dash-rank dash-asis"><thead><tr><th>Curso</th><th>Maestros</th><th>Monitores</th><th>Alumnos</th><th>Aprobados</th><th>% Aprobados</th></tr></thead><tbody>'+filasApro+filaTotalApro+'</tbody></table></div>' +
        '<p class="hint-text" style="margin:10px 0 0"><b>Alumnos</b>: inscritos del curso. <b>Aprobados</b>: alumnos con estado Aprobado en Promedio Final. <b>% Aprobados</b> = Aprobados ÷ Alumnos.</p>' +
      '</div>' +
      '<div class="card">' +
        '<h3 style="margin-top:0">Promedio de asistencia por curso (%) <span class="badge-muted">General: '+fmtPct(gProm)+'</span></h3>' +
        '<div class="bar-chart">'+barras+
          '<div class="bar-row bar-axis"><div></div><div class="bar-ticks"><span>0%</span><span>25%</span><span>50%</span><span>75%</span><span>100%</span></div><div></div></div>' +
        '</div>' +
      '</div>' +
      '<div class="card">' +
        '<h3 style="margin-top:0">Asistencia Cursos Presenciales</h3>' +
        '<div class="table-wrap"><table class="dash-rank dash-asis"><thead><tr><th>Curso</th><th>Maestros</th><th>Monitores</th><th>Alumnos</th>'+cabClases+'<th>Promedio</th><th>Nunca asistió</th></tr></thead><tbody>'+filasAsis+filaTotal+'</tbody></table></div>' +
        '<p class="hint-text" style="margin:10px 0 0"><b>Alumnos</b>: inscritos del curso. <b>Clase 1-9</b>: alumnos que asistieron en esa clase. <b>Promedio</b>: suma de asistencias ÷ (alumnos × clases con asistencia registrada), por ejemplo 100 inscritos con 80 y 60 asistentes en las clases 1 y 2 = (80+60) ÷ (100×2) = 70%. <b>Nunca asistió</b>: alumnos sin ninguna asistencia hasta hoy.</p>' +
      '</div>'
      : '') +
    '<div class="card">' +
      '<div class="toolbar" style="margin-bottom:14px">' +
        '<div class="field"><label>Trimestre</label><select id="dash-trimestre">'+opTrim+'</select></div>' +
        '<div class="field"><label>Semana</label><select id="dash-semana">'+opSem+'</select></div>' +
      '</div>' +
      '<div class="stat-row compact">' +
        '<div class="stat"><div class="num">'+tot.inscritos+'</div><div class="lbl">Inscritos</div></div>' +
        '<div class="stat"><div class="num">'+tot.asis+'</div><div class="lbl">Asistieron ('+etiqueta+')</div></div>' +
        '<div class="stat"><div class="num">'+tot.devo+'</div><div class="lbl">Devocionales</div></div>' +
        '<div class="stat"><div class="num">'+tot.vers+'</div><div class="lbl">Versículos</div></div>' +
        '<div class="stat"><div class="num">'+tot.inter+'</div><div class="lbl">Intercesiones</div></div>' +
      '</div>' +
      (filas.length ? '' : '<div class="empty"><p>No hay cursos en este trimestre.</p></div>') +
    '</div>' +
    (filas.length ? '<div class="card"><h3 style="margin-top:0">Avance semanal por curso</h3>'+detalle+'</div>' : '');

  document.getElementById("dash-trimestre").addEventListener("change", function(e){
    adminViewState.dashTrimestre = e.target.value;
    adminViewState.dashSemana = null;
    renderAdminTab();
  });
  document.getElementById("dash-semana").addEventListener("change", function(e){
    adminViewState.dashSemana = e.target.value === "all" ? "all" : parseInt(e.target.value, 10);
    renderAdminTab();
  });
}

function renderAdminMasivo(host){
  var opcionesTrimestres = db.trimestres.map(function(t){
    return '<option value="'+t.id+'">'+escapeHtml(t.nombre)+'</option>';
  }).join("");
  var opcionesMonitores = '<option value="">Sin asignar</option>' + db.usuarios.filter(function(u){return u.rol!=="admin";}).sort(compararPersonas).map(function(m){
    return '<option value="'+escapeHtml(m.dni)+'">'+escapeHtml(nombreLista(m))+'</option>';
  }).join("");

  var filtroInscTrimestre = adminViewState.masivoInscTrimestre;
  var cursosInsc = filtroInscTrimestre ? cursosDeTrimestre(filtroInscTrimestre) : db.cursos;
  var opcionesTrimestresInsc = '<option value="">Todos los trimestres</option>' + db.trimestres.map(function(t){
    return '<option value="'+t.id+'" '+(t.id===filtroInscTrimestre?"selected":"")+'>'+escapeHtml(t.nombre)+'</option>';
  }).join("");
  var opcionesCursosInsc = cursosInsc.map(function(c){
    var t = findTrimestre(c.trimestreId);
    return '<option value="'+c.id+'">'+escapeHtml(c.nombre + " — " + (t?t.nombre:""))+'</option>';
  }).join("");

  host.innerHTML =
    '<div class="card">' +
      '<h2>Creación masiva de cursos</h2>' +
      '<p class="hint-text">Un nombre de curso por línea. Se crearán todos en el trimestre y con el monitor seleccionados.</p>' +
      '<div class="toolbar">' +
        '<div class="field"><label>Trimestre</label><select id="sel-masivo-trimestre">'+opcionesTrimestres+'</select></div>' +
        '<div class="field"><label>Monitor (opcional)</label><select id="sel-masivo-monitor">'+opcionesMonitores+'</select></div>' +
      '</div>' +
      '<textarea class="bulk" id="txt-masivo-cursos" placeholder="Fundamentos de Liderazgo\nDiscipulado Avanzado\nServicio y Adoración"></textarea>' +
      '<div style="margin-top:12px"><button class="btn" data-action="masivo-cursos">Crear cursos</button></div>' +
    '</div>' +
    '<div class="card">' +
      '<h2>Inscripción masiva de alumnos</h2>' +
      '<p class="hint-text">Formato por línea: <code>DNI,Apellidos,Nombres,Celular</code>. Si el DNI ya existe, solo se actualizan sus datos y se inscribe al curso. La clave de ingreso será el número de celular.</p>' +
      (db.cursos.length ?
        '<div class="toolbar" style="margin-bottom:14px">' +
          '<div class="field"><label>Trimestre</label><select id="filtro-masivo-insc-trimestre">'+opcionesTrimestresInsc+'</select></div>' +
          '<div class="field"><label>Curso destino</label><select id="sel-masivo-curso">'+opcionesCursosInsc+'</select></div>' +
        '</div>'
        : '<p class="hint-text" style="color:var(--warn)">Debe crear al menos un curso antes de inscribir alumnos.</p>') +
      '<textarea class="bulk" id="txt-masivo-alumnos" placeholder="30000005,Rios Vega,Carla,977000005\n30000006,Diaz Soto,Jose,977000006"></textarea>' +
      '<div style="margin-top:12px"><button class="btn" data-action="masivo-alumnos" '+(db.cursos.length && cursosInsc.length ?"":"disabled")+'>Inscribir alumnos</button></div>' +
      (db.cursos.length && !cursosInsc.length ? '<p class="hint-text" style="color:var(--warn)">No hay cursos en el trimestre elegido.</p>' : '') +
    '</div>';

  var selFiltroTrim = document.getElementById("filtro-masivo-insc-trimestre");
  if(selFiltroTrim) selFiltroTrim.addEventListener("change", function(e){
    adminViewState.masivoInscTrimestre = e.target.value;
    renderAdminTab();
  });
}

// ---- Modales de administración ----
// Monitores que aún no están asignados a OTRO curso del mismo trimestre.
function monitoresDisponibles(trimestreId, cursoIdActual){
  var usados = {};
  db.cursos.forEach(function(c){
    if(c.trimestreId === trimestreId && c.id !== cursoIdActual){
      monitoresDeCurso(c).forEach(function(d){ usados[d] = true; });
    }
  });
  return db.usuarios.filter(function(u){ return u.rol !== "admin" && !usados[u.dni]; })
    .sort(compararPersonas);
}
var ETIQUETAS_EQUIPO = ["Maestro 1","Maestro 2","Monitor 1","Monitor 2"];
// seleccionados: [maestro1, maestro2, monitor1, monitor2]
function htmlSelectoresEquipo(trimestreId, cursoIdActual, seleccionados){
  var disponibles = monitoresDisponibles(trimestreId, cursoIdActual);
  var html = "";
  for(var i=0; i<ETIQUETAS_EQUIPO.length; i++){
    var propio = seleccionados[i] || "";
    var otros = seleccionados.filter(function(d, j){ return j !== i && d; });
    var ops = '<option value="">Sin asignar</option>' + disponibles.filter(function(u){ return otros.indexOf(u.dni) === -1; }).map(function(m){
      return '<option value="'+escapeHtml(m.dni)+'" '+(m.dni===propio?"selected":"")+'>'+escapeHtml(nombreLista(m))+'</option>';
    }).join("");
    html += '<div class="field" style="margin-bottom:10px"><label>'+ETIQUETAS_EQUIPO[i]+'</label><select class="f-curso-equipo-sel">'+ops+'</select></div>';
  }
  return html;
}
function leerSelectoresEquipo(){
  return Array.prototype.slice.call(document.querySelectorAll(".f-curso-equipo-sel")).map(function(sel){ return sel.value; });
}
function refrescarSelectoresEquipo(cursoIdActual){
  var trimestreId = document.getElementById("f-curso-trimestre").value;
  var disponibles = monitoresDisponibles(trimestreId, cursoIdActual).map(function(u){ return u.dni; });
  var actuales = leerSelectoresEquipo().map(function(d){ return disponibles.indexOf(d) > -1 ? d : ""; });
  document.getElementById("f-curso-monitores").innerHTML = htmlSelectoresEquipo(trimestreId, cursoIdActual, actuales);
}

function openCursoModal(cursoId){
  var curso = cursoId ? findCurso(cursoId) : null;
  var trimestreInicial = curso ? curso.trimestreId : (db.trimestres[0] ? db.trimestres[0].id : "");
  var opcionesTrimestres = db.trimestres.map(function(t){
    return '<option value="'+t.id+'" '+(t.id===trimestreInicial?"selected":"")+'>'+escapeHtml(t.nombre)+'</option>';
  }).join("");
  var maes = curso ? maestrosDeCurso(curso) : [];
  var mons = curso ? soloMonitoresDeCurso(curso) : [];
  var seleccionados = [maes[0]||"", maes[1]||"", mons[0]||"", mons[1]||""];
  var html = modalShell(
    curso ? "Editar curso" : "Nuevo curso",
    '<div class="field" style="margin-bottom:14px"><label>Nombre del curso</label><input type="text" id="f-curso-nombre" value="'+escapeHtml(curso?curso.nombre:"")+'"></div>' +
    '<div class="field" style="margin-bottom:14px"><label>Trimestre</label><select id="f-curso-trimestre">'+opcionesTrimestres+'</select></div>' +
    '<p class="hint-text" style="margin:0 0 10px">Hasta 2 maestros y 2 monitores por curso (mismo acceso a la vista Monitor). Una persona no puede estar en dos cursos del mismo trimestre.</p>' +
    '<div id="f-curso-monitores">'+htmlSelectoresEquipo(trimestreInicial, curso?curso.id:null, seleccionados)+'</div>',
    '<button class="btn secondary" data-action="close-modal">Cancelar</button>' +
    '<button class="btn" data-action="save-curso" data-id="'+(curso?curso.id:"")+'">Guardar</button>'
  );
  openModal(html);
  var idActual = curso ? curso.id : null;
  document.getElementById("f-curso-trimestre").addEventListener("change", function(){ refrescarSelectoresEquipo(idActual); });
  document.getElementById("f-curso-monitores").addEventListener("change", function(){ refrescarSelectoresEquipo(idActual); });
}

// ---- Inscripción de un alumno dentro del modal Editar/Nuevo alumno ----
var MAX_CURSOS_ALUMNO = 3;
function cursosInscritosEnTrimestre(dni, trimestreId){
  return cursosDeAlumno(dni).filter(function(x){ return x.trimestreId === trimestreId; }).map(function(c){ return c.id; });
}
// Hasta 3 selectores de curso (un alumno puede estar en 2 o 3 cursos); no se repiten entre sí.
function htmlSelectoresCursosAlumno(trimestreId, seleccionados){
  var cursos = cursosDeTrimestre(trimestreId);
  var html = "";
  for(var i=0; i<MAX_CURSOS_ALUMNO; i++){
    var propio = seleccionados[i] || "";
    var otros = seleccionados.filter(function(d, j){ return j !== i && d; });
    var ops = '<option value="">Sin curso</option>' + cursos.filter(function(c){ return otros.indexOf(c.id) === -1; }).map(function(c){
      return '<option value="'+c.id+'" '+(c.id===propio?"selected":"")+'>'+escapeHtml(c.nombre)+'</option>';
    }).join("");
    html += '<div class="field" style="margin-top:10px"><label>Curso '+(i+1)+'</label><select class="f-p-curso-sel">'+ops+'</select></div>';
  }
  return html;
}
function leerCursosAlumnoModal(){
  return Array.prototype.slice.call(document.querySelectorAll(".f-p-curso-sel")).map(function(x){ return x.value; });
}

function openPersonaModal(dni, rol){
  var persona = dni ? findUsuario(dni) : null;
  var esAlu = rol === "estudiante";
  var extra = "";
  var trimInicial = "";
  if(esAlu){
    trimInicial = adminViewState.filtroAlumnosTrimestre || "";
    if(!trimInicial && persona){
      var cs = cursosDeAlumno(persona.dni);
      if(cs.length) trimInicial = cs[0].trimestreId;
    }
    if(!trimInicial && db.trimestres[0]) trimInicial = db.trimestres[0].id;
    var cursosActuales = persona ? cursosInscritosEnTrimestre(persona.dni, trimInicial) : [];
    var opTrim = db.trimestres.map(function(t){
      return '<option value="'+t.id+'" '+(t.id===trimInicial?"selected":"")+'>'+escapeHtml(t.nombre)+'</option>';
    }).join("");
    extra =
      '<div class="field" style="margin-top:14px"><label>Trimestre</label><select id="f-p-trimestre">'+opTrim+'</select></div>' +
      '<p class="hint-text" style="margin:12px 0 0">Cursos inscritos en este trimestre (hasta '+MAX_CURSOS_ALUMNO+').</p>' +
      '<div id="f-p-cursos">'+htmlSelectoresCursosAlumno(trimInicial, cursosActuales)+'</div>';
  }
  var html = modalShell(
    persona ? "Editar " + (esAlu?"alumno":"monitor") : "Nuevo " + (esAlu?"alumno":"monitor"),
    '<div class="field" style="margin-bottom:14px"><label>Nombres</label><input type="text" id="f-p-nombre" value="'+escapeHtml(persona?persona.nombre:"")+'"></div>' +
    '<div class="field" style="margin-bottom:14px"><label>Apellidos</label><input type="text" id="f-p-apellido" value="'+escapeHtml(persona?persona.apellido:"")+'"></div>' +
    '<div class="field" style="margin-bottom:14px"><label>DNI (usuario de ingreso)</label><input type="text" id="f-p-dni" value="'+escapeHtml(persona?persona.dni:"")+'" '+(persona?"disabled":"")+'></div>' +
    '<div class="field"><label>Celular (clave de ingreso)</label><input type="text" id="f-p-celular" value="'+escapeHtml(persona?persona.celular:"")+'"></div>' + extra,
    '<button class="btn secondary" data-action="close-modal">Cancelar</button>' +
    '<button class="btn" data-action="save-persona" data-dni="'+escapeHtml(persona?persona.dni:"")+'" data-rol="'+rol+'">Guardar</button>'
  );
  openModal(html);
  if(esAlu){
    document.getElementById("f-p-trimestre").addEventListener("change", function(e){
      var actuales = persona ? cursosInscritosEnTrimestre(persona.dni, e.target.value) : [];
      document.getElementById("f-p-cursos").innerHTML = htmlSelectoresCursosAlumno(e.target.value, actuales);
    });
    document.getElementById("f-p-cursos").addEventListener("change", function(){
      var trim = document.getElementById("f-p-trimestre").value;
      document.getElementById("f-p-cursos").innerHTML = htmlSelectoresCursosAlumno(trim, leerCursosAlumnoModal());
    });
  }
}
function openInscribirModal(dni){
  var user = findUsuario(dni);
  var yaInscrito = db.inscripciones.filter(function(i){ return i.dni===dni; }).map(function(i){return i.cursoId;});
  var disponibles = db.cursos.filter(function(c){ return yaInscrito.indexOf(c.id) === -1; });
  var opciones = disponibles.map(function(c){
    var t = findTrimestre(c.trimestreId);
    return '<option value="'+c.id+'">'+escapeHtml(c.nombre+" — "+(t?t.nombre:""))+'</option>';
  }).join("");
  var inscritoEnRows = cursosDeAlumno(dni).map(function(c){
    return '<li>'+escapeHtml(c.nombre)+' <button class="btn small danger" data-action="retirar-curso" data-dni="'+escapeHtml(dni)+'" data-curso="'+c.id+'">Retirar</button></li>';
  }).join("");
  var html = modalShell(
    "Inscripciones de " + user.nombre + " " + user.apellido,
    '<p style="margin-top:0;font-weight:700;font-size:.85rem;color:var(--ink-soft)">Cursos actuales</p>' +
    (inscritoEnRows ? '<ul style="padding-left:18px;margin:0 0 16px">'+inscritoEnRows+'</ul>' : '<p class="hint-text" style="margin:0 0 16px">Sin cursos inscritos.</p>') +
    (disponibles.length ?
      '<div class="field"><label>Inscribir en nuevo curso</label><select id="f-inscribir-curso">'+opciones+'</select></div>'
      : '<p class="hint-text">No hay cursos disponibles para inscribir.</p>'),
    '<button class="btn secondary" data-action="close-modal">Cerrar</button>' +
    (disponibles.length ? '<button class="btn" data-action="confirmar-inscribir" data-dni="'+escapeHtml(dni)+'">Inscribir</button>' : "")
  );
  openModal(html);
}

// ---------------------------------------------------------------------
// Router principal
// ---------------------------------------------------------------------
function route(){
  var user = currentUser();
  var loadingScreen = document.getElementById("screen-loading");
  var connErrorScreen = document.getElementById("screen-conn-error");
  var vistaScreen = document.getElementById("screen-vista-selector");
  if(loadingScreen) loadingScreen.classList.add("hidden");
  if(connErrorScreen) connErrorScreen.classList.add("hidden");
  if(vistaScreen) vistaScreen.classList.add("hidden");
  var loginScreen = document.getElementById("screen-login");
  var appScreen = document.getElementById("screen-app");
  if(!user){
    loginScreen.classList.remove("hidden");
    appScreen.classList.add("hidden");
    document.getElementById("login-error").classList.remove("show");
    return;
  }
  var vistas = vistasDisponibles(user);
  var vista = (session.vista && vistas.indexOf(session.vista) > -1) ? session.vista : vistas[0];
  loginScreen.classList.add("hidden");
  appScreen.classList.remove("hidden");
  document.getElementById("app-header").innerHTML = renderHeader(user, vista, vistas);
  if(vista === "admin") renderAdminView(user);
  else if(vista === "monitor") renderMonitorView(user);
  else renderAlumnoView(user);
}

// ---------------------------------------------------------------------
// Delegación de eventos
// ---------------------------------------------------------------------
document.addEventListener("click", async function(e){
  var overlay = e.target.closest && e.target.closest(".modal-overlay");
  if(overlay && !e.target.closest("[data-stop]")){ closeModal(); return; }

  var el = e.target.closest && e.target.closest("[data-action]");
  if(!el) return;
  var action = el.getAttribute("data-action");
  var user = currentUser();

  try{
    switch(action){
      case "importar-notas": {
        var fi = document.getElementById("file-importar-notas"); if(fi) fi.click(); break;
      }
      case "exportar-asistencia": exportarAsistencia(); break;
      case "close-modal": closeModal(); break;
      case "logout": logout(); break;
      case "choose-vista": {
        session.vista = el.getAttribute("data-vista");
        saveSession();
        route();
        break;
      }
      case "switch-vista": {
        var uForVista = currentUser();
        session.vista = null;
        saveSession();
        showVistaSelector(uForVista, vistasDisponibles(uForVista));
        break;
      }

      case "open-scan-picker": {
        var cursos = cursosDeMonitor(user.dni).filter(function(c){ return c.trimestreId === monitorViewState.trimestreId; });
        var cursoId = monitorViewState.cursoId || (cursos[0] && cursos[0].id);
        if(!cursoId){ toast("No tiene un curso asignado en este trimestre.", "err"); break; }
        var cursoParaEscaneo = findCurso(cursoId);
        if(cursoParaEscaneo && cursoParaEscaneo.bloqueado){ toast("Este curso está bloqueado por el administrador.", "err"); break; }
        openQrScanModal(cursoId, monitorViewState.semana);
        break;
      }
      case "show-my-qr": openQrShowModal(user.dni); break;

      case "open-scan-picker-intercesion": {
        if(!adminIntercesionState.trimestreId){ toast("Seleccione un trimestre en el módulo de Intercesión.", "err"); break; }
        openQrScanModal(adminIntercesionState.cursoId, adminIntercesionState.semana, "intercesion");
        break;
      }
      case "set-semana-ic": adminIntercesionState.semana = parseInt(el.getAttribute("data-semana"),10); renderAdminIntercesionTable(); break;
      case "toggle-interc": {
        var icDni = el.getAttribute("data-dni");
        var icCurso = el.getAttribute("data-curso") || adminIntercesionState.cursoId;
        upsertAsistenciaOptimista(icDni, icCurso, adminIntercesionState.semana, {intercesion: el.checked});
        renderAdminIntercesionTable();
        break;
      }
      case "reset-semana-interc": {
        var icDni2 = el.getAttribute("data-dni");
        var icCurso2 = el.getAttribute("data-curso") || adminIntercesionState.cursoId;
        upsertAsistenciaOptimista(icDni2, icCurso2, adminIntercesionState.semana, {intercesion:false});
        toast("Intercesión restablecida.");
        renderAdminIntercesionTable();
        break;
      }

      case "set-semana": {
        var semVal = el.getAttribute("data-semana");
        monitorViewState.semana = semVal === "final" ? "final" : parseInt(semVal, 10);
        renderMonitorTable();
        break;
      }
      case "toggle": {
        var cursoTog = findCurso(monitorViewState.cursoId);
        if(cursoTog && cursoTog.bloqueado){ toast("Este curso está bloqueado por el administrador.", "err"); renderMonitorTable(); break; }
        var dni = el.getAttribute("data-dni"), campo = el.getAttribute("data-campo");
        var patch = {}; patch[campo] = el.checked;
        if(el.checked && campo==="asistio") patch.fecha = new Date().toISOString();
        upsertAsistenciaOptimista(dni, monitorViewState.cursoId, monitorViewState.semana, patch);
        renderMonitorTable();
        break;
      }
      case "reset-semana": {
        var cursoRes = findCurso(monitorViewState.cursoId);
        if(cursoRes && cursoRes.bloqueado){ toast("Este curso está bloqueado por el administrador.", "err"); break; }
        var d = el.getAttribute("data-dni");
        resetAsistenciaOptimista(d, monitorViewState.cursoId, monitorViewState.semana);
        toast("Registro restablecido.");
        renderMonitorTable();
        break;
      }

      case "admin-tab": adminViewState.tab = el.getAttribute("data-tab"); renderAdminView(user); break;
      case "new-curso": openCursoModal(null); break;
      case "edit-curso": openCursoModal(el.getAttribute("data-id")); break;
      case "del-curso": {
        var cid = el.getAttribute("data-id");
        if(confirm("¿Eliminar este curso? Se eliminarán también sus inscripciones y registros de asistencia.")){
          await sbDelete("cursos", {id:cid});
          await fetchAll();
          toast("Curso eliminado."); renderAdminTab();
        }
        break;
      }
      case "save-curso": {
        var nombre = document.getElementById("f-curso-nombre").value.trim();
        var trimestreId = document.getElementById("f-curso-trimestre").value;
        var equipoSel = leerSelectoresEquipo();
        var maestrosSel = [equipoSel[0], equipoSel[1]].filter(Boolean);
        var monitoresSel = [equipoSel[2], equipoSel[3]].filter(Boolean);
        var todosSel = maestrosSel.concat(monitoresSel);
        if(!nombre){ toast("Ingrese el nombre del curso.", "err"); break; }
        var id = el.getAttribute("data-id");
        if(todosSel.some(function(d,i){ return todosSel.indexOf(d) !== i; })){ toast("No repita la misma persona en un curso.", "err"); break; }
        var ocupados = {};
        db.cursos.forEach(function(c){ if(c.trimestreId===trimestreId && c.id!==id) monitoresDeCurso(c).forEach(function(d){ ocupados[d]=c.nombre; }); });
        var repetido = todosSel.filter(function(d){ return ocupados[d]; })[0];
        if(repetido){ var mr = findUsuario(repetido); toast((mr?mr.nombre+" "+mr.apellido:"La persona")+" ya está en el curso "+ocupados[repetido]+" de este trimestre.", "err"); break; }
        var cursoExistente = id ? findCurso(id) : null;
        var row = cursoToRow({nombre:nombre, trimestreId:trimestreId, maestrosDni:maestrosSel, monitoresDni:monitoresSel, bloqueado: cursoExistente ? cursoExistente.bloqueado : false});
        if(id) await sbUpdate("cursos", {id:id}, row);
        else await sbInsert("cursos", row);
        await fetchAll();
        closeModal(); toast("Curso guardado."); renderAdminTab();
        break;
      }
      case "toggle-bloqueo-curso": {
        var bcid = el.getAttribute("data-id");
        var cursoB = findCurso(bcid);
        if(!cursoB) break;
        var nuevoEstado = !cursoB.bloqueado;
        await sbUpdate("cursos", {id:bcid}, {bloqueado: nuevoEstado});
        await fetchAll();
        toast(nuevoEstado ? "Curso bloqueado. El monitor ya no podrá modificarlo." : "Curso desbloqueado.");
        renderAdminTab();
        break;
      }

      case "new-persona": openPersonaModal(null, el.getAttribute("data-rol")); break;
      case "edit-persona": openPersonaModal(el.getAttribute("data-dni"), el.getAttribute("data-rol")); break;
      case "del-persona": {
        var pdni = el.getAttribute("data-dni");
        if(confirm("¿Eliminar esta persona? Se eliminarán sus inscripciones y registros de asistencia.")){
          // quitarlo de la lista de monitores de los cursos donde figure
          var cursosConEl = db.cursos.filter(function(c){ return esMonitorDe(c, pdni); });
          for(var ci=0; ci<cursosConEl.length; ci++){
            var cc = cursosConEl[ci];
            var maesR = maestrosDeCurso(cc).filter(function(d){ return d!==pdni; });
            var monsR = soloMonitoresDeCurso(cc).filter(function(d){ return d!==pdni; });
            await sbUpdate("cursos", {id:cc.id}, {maestros:maesR, monitores:monsR, monitor_dni:(monsR[0]||maesR[0]||null)});
          }
          await sbDelete("usuarios", {dni:pdni});
          await fetchAll();
          toast("Registro eliminado."); renderAdminTab();
        }
        break;
      }
      case "save-persona": {
        var nombres = limpiarTexto(document.getElementById("f-p-nombre").value);
        var apellidos = limpiarTexto(document.getElementById("f-p-apellido").value);
        var pdniField = limpiarDni(document.getElementById("f-p-dni").value);
        var celular = limpiarCelular(document.getElementById("f-p-celular").value);
        var rol = el.getAttribute("data-rol");
        var existingDni = el.getAttribute("data-dni");
        if(!nombres || !apellidos || !pdniField || !celular){ toast("Complete todos los campos.", "err"); break; }
        var dniFinal = existingDni || pdniField;
        if(!existingDni){
          if(findUsuario(pdniField)){ toast("Ya existe una persona con ese DNI.", "err"); break; }
          await sbInsert("usuarios", {dni:pdniField, celular:celular, nombre:nombres, apellido:apellidos, rol:rol, activo:true});
        } else {
          await sbUpdate("usuarios", {dni:existingDni}, {nombre:nombres, apellido:apellidos, celular:celular});
        }
        // Alumno: actualizar los cursos inscritos (hasta 3) en el trimestre elegido
        if(document.getElementById("f-p-cursos")){
          var trimAlu = document.getElementById("f-p-trimestre").value;
          var elegidos = leerCursosAlumnoModal().filter(Boolean);
          var actualesTrim = db.inscripciones.filter(function(i){
            if(i.dni !== dniFinal) return false;
            var cc = findCurso(i.cursoId);
            return cc && cc.trimestreId === trimAlu;
          }).map(function(i){ return i.cursoId; });
          // retirar los que se quitaron (los que se mantienen conservan sus notas)
          for(var ii=0; ii<actualesTrim.length; ii++){
            if(elegidos.indexOf(actualesTrim[ii]) === -1) await sbDelete("inscripciones", {dni:dniFinal, curso_id:actualesTrim[ii]});
          }
          for(var jj=0; jj<elegidos.length; jj++){
            if(actualesTrim.indexOf(elegidos[jj]) === -1) await sbInsert("inscripciones", {dni:dniFinal, curso_id:elegidos[jj]});
          }
        }
        await fetchAll();
        closeModal(); toast("Guardado correctamente."); renderAdminTab();
        break;
      }
      case "inscribir-persona": openInscribirModal(el.getAttribute("data-dni")); break;
      case "confirmar-inscribir": {
        var idni = el.getAttribute("data-dni");
        var selCurso = document.getElementById("f-inscribir-curso");
        if(!selCurso || !selCurso.value){ toast("Seleccione un curso.", "err"); break; }
        await sbInsert("inscripciones", {dni:idni, curso_id:selCurso.value});
        await fetchAll();
        toast("Alumno inscrito."); openInscribirModal(idni);
        break;
      }
      case "retirar-curso": {
        var rdni = el.getAttribute("data-dni"), rcurso = el.getAttribute("data-curso");
        await sbDelete("inscripciones", {dni:rdni, curso_id:rcurso});
        await fetchAll();
        toast("Alumno retirado del curso."); openInscribirModal(rdni);
        break;
      }

      case "add-trimestre": {
        var tn = document.getElementById("inp-nuevo-trimestre").value.trim();
        if(!tn){ toast("Ingrese el nombre del trimestre.", "err"); break; }
        await sbInsert("trimestres", {nombre:tn});
        await fetchAll();
        toast("Trimestre agregado."); renderAdminTab();
        break;
      }
      case "del-trimestre": {
        var tid = el.getAttribute("data-id");
        if(cursosDeTrimestre(tid).length){ toast("No se puede eliminar: tiene cursos asociados.", "err"); break; }
        if(confirm("¿Eliminar este trimestre?")){
          await sbDelete("trimestres", {id:tid});
          await fetchAll();
          toast("Trimestre eliminado."); renderAdminTab();
        }
        break;
      }

      case "masivo-cursos": {
        var trimestreSel = document.getElementById("sel-masivo-trimestre").value;
        var monitorSel = document.getElementById("sel-masivo-monitor").value;
        var lineas = document.getElementById("txt-masivo-cursos").value.split("\n").map(function(s){return s.trim();}).filter(Boolean);
        if(!lineas.length){ toast("Ingrese al menos un nombre de curso.", "err"); break; }
        if(monitorSel){
          var yaUsado = db.cursos.some(function(c){ return c.trimestreId===trimestreSel && esMonitorDe(c, monitorSel); });
          if(lineas.length > 1){ toast("Un monitor no puede estar en varios cursos del mismo trimestre. Cree los cursos sin monitor y asígnelos desde Editar.", "err"); break; }
          if(yaUsado){ toast("Ese monitor ya está asignado a otro curso de este trimestre.", "err"); break; }
        }
        var filas = lineas.map(function(nombre){ return cursoToRow({nombre:nombre, trimestreId:trimestreSel, maestrosDni: [], monitoresDni: monitorSel ? [monitorSel] : [], bloqueado:false}); });
        await sbInsert("cursos", filas);
        await fetchAll();
        toast(lineas.length + " curso(s) creado(s)."); renderAdminTab();
        break;
      }
      case "masivo-alumnos": {
        var cursoSel = document.getElementById("sel-masivo-curso");
        if(!cursoSel){ toast("Debe existir un curso destino.", "err"); break; }
        var cursoDestino = cursoSel.value;
        var lineasA = document.getElementById("txt-masivo-alumnos").value.split("\n").map(function(s){return s.trim();}).filter(Boolean);
        var nuevos = [], existentesPatch = [], inscripcionesNuevas = [];
        lineasA.forEach(function(linea){
          var partes = linea.split(",").map(function(s){return s.trim();});
          if(partes.length < 4) return;
          var dni=limpiarDni(partes[0]), ape=limpiarTexto(partes[1]), nom=limpiarTexto(partes[2]), cel=limpiarCelular(partes[3]);
          if(!dni || !ape || !nom) return;
          var existente = findUsuario(dni);
          if(existente) existentesPatch.push({dni:dni, nombre:nom, apellido:ape, celular:cel});
          else nuevos.push({dni:dni, celular:cel, nombre:nom, apellido:ape, rol:"estudiante", activo:true});
          var yaInscrito = db.inscripciones.some(function(i){ return i.dni===dni && i.cursoId===cursoDestino; });
          if(!yaInscrito) inscripcionesNuevas.push({dni:dni, curso_id:cursoDestino});
        });
        if(nuevos.length) await sbInsert("usuarios", nuevos);
        for(var pi=0; pi<existentesPatch.length; pi++){
          var p = existentesPatch[pi];
          await sbUpdate("usuarios", {dni:p.dni}, {nombre:p.nombre, apellido:p.apellido, celular:p.celular});
        }
        if(inscripcionesNuevas.length) await sbInsert("inscripciones", inscripcionesNuevas);
        await fetchAll();
        toast(nuevos.length+" creados, "+existentesPatch.length+" actualizados, "+inscripcionesNuevas.length+" inscritos.", "ok");
        renderAdminTab();
        break;
      }
    }
  }catch(err){
    console.error("Error procesando acción '"+action+"':", err);
  }
});

// Notas finales (Trabajo Final / Examen Final): se guardan al perder el foco
// o presionar Enter (evento "change"), no en cada tecla, para no saturar la API.
document.addEventListener("change", async function(e){
  var el = e.target.closest && e.target.closest('[data-action="set-nota"]');
  if(!el) return;
  var dni = el.getAttribute("data-dni");
  var campo = el.getAttribute("data-campo"); // trabajoFinal | examenFinal
  var cursoId = monitorViewState.cursoId;
  var val = parseFloat(el.value);
  if(isNaN(val)) val = 0;
  val = Math.max(0, Math.min(20, val));
  el.value = val;

  var insc = db.inscripciones.find(function(i){ return i.dni===dni && i.cursoId===cursoId; });
  if(insc) insc[campo] = val;

  var patch = {};
  patch[campo === "trabajoFinal" ? "trabajo_final" : "examen_final"] = val;
  try{
    await sbUpdate("inscripciones", {dni:dni, curso_id:cursoId}, patch);
    toast("Nota guardada.");
  }catch(err){
    // sbUpdate ya muestra un toast de error
  }
  renderMonitorTable();
});


// ---------------------------------------------------------------------
// Importar / Exportar (Promedio Final)
// ---------------------------------------------------------------------
function normHeader(x){
  return String(x==null?"":x).normalize("NFD").replace(/[̀-ͯ]/g,"").toLowerCase().replace(/\s+/g," ").trim();
}
function notaDeCelda(v){
  if(v==null) return 0;
  var t = String(v).trim().replace(",",".");
  if(t==="" || t==="-" || t==="–" || t==="—") return 0;
  var n = parseFloat(t);
  if(isNaN(n)) return 0;
  return Math.max(0, Math.min(20, n));
}
function tokensNombre(x){
  return normHeader(x).replace(/[,.]/g," ").split(" ").filter(Boolean).sort().join(" ");
}

function exportarAsistencia(){
  var cursoId = monitorViewState.cursoId;
  var curso = findCurso(cursoId);
  if(!curso){ toast("Selecciona un curso.","err"); return; }
  if(typeof XLSX === "undefined"){ toast("No se cargó la librería de Excel. Recarga la página.","err"); return; }
  var alumnos = inscritosDeCurso(cursoId).sort(compararPersonas);
  var filas = alumnos.map(function(a){
    return { "Alumno": nombreLista(a), "Asistencia": calcularTotalesSemanas(a.dni, cursoId).totalAsis };
  });
  var ws = XLSX.utils.json_to_sheet(filas, {header:["Alumno","Asistencia"]});
  ws["!cols"] = [{wch:38},{wch:12}];
  var wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Asistencia");
  var nombre = ("Asistencia - " + curso.nombre).replace(/[^\p{L}\p{N} ._-]/gu," ").replace(/\s+/g," ").trim();
  XLSX.writeFile(wb, nombre + ".xlsx");
  toast("Excel exportado.");
}

async function importarNotas(file){
  var cursoId = monitorViewState.cursoId;
  var curso = findCurso(cursoId);
  if(!curso) return;
  if(curso.bloqueado){ toast("Este curso está bloqueado por el administrador.","err"); return; }
  if(typeof XLSX === "undefined"){ toast("No se cargó la librería de Excel. Recarga la página.","err"); return; }
  var filas;
  try{
    var wb;
    if(/\.csv$/i.test(file.name)){
      var txt = await file.text();   // UTF-8 (tildes y ñ)
      wb = XLSX.read(txt.replace(/^\uFEFF/,""), {type:"string"});
    }else{
      wb = XLSX.read(await file.arrayBuffer(), {type:"array"});
    }
    filas = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {header:1, raw:false, defval:""});
  }catch(err){
    console.error(err); toast("No se pudo leer el archivo.","err"); return;
  }
  // Fila de encabezados: la primera que contenga las columnas de notas
  var COL_T = normHeader("Tarea:Tarea Final (Real)"), COL_E = normHeader("Cuestionario:Examen final (Real)");
  var hi = -1, iT=-1, iE=-1;
  for(var r=0; r<Math.min(filas.length,15) && hi<0; r++){
    var h = filas[r].map(normHeader);
    var t = h.indexOf(COL_T), e = h.indexOf(COL_E);
    if(t>-1 || e>-1){ hi=r; iT=t; iE=e; }
  }
  if(hi<0){ toast("No se encontraron las columnas 'Tarea:Tarea Final (Real)' ni 'Cuestionario:Examen final (Real)'.","err",6000); return; }
  var h = filas[hi].map(normHeader);
  function col(names){ for(var k=0;k<names.length;k++){ var i=h.indexOf(names[k]); if(i>-1) return i; } return -1; }
  var iDni = col(["dni","documento","numero de documento","numero de id","n de id","nº de id","id","numero de identificacion","username","nombre de usuario"]);
  var iNom = col(["nombre","nombres"]);
  var iApe = col(["apellido(s)","apellido","apellidos"]);
  var iAlu = col(["alumno","estudiante","nombre completo"]);

  var inscritos = inscritosDeCurso(cursoId);
  var porDni = {}, porNombre = {};
  inscritos.forEach(function(a){
    porDni[limpiarDni(a.dni)] = a;
    porNombre[tokensNombre(a.nombre+" "+a.apellido)] = a;
  });

  var cambios = [], noEncontrados = 0;
  for(var i=hi+1;i<filas.length;i++){
    var f = filas[i];
    if(!f || f.every(function(x){ return String(x).trim()===""; })) continue;
    var alumno = null;
    if(iDni>-1){ var d = limpiarDni(f[iDni]); if(d && porDni[d]) alumno = porDni[d]; }
    if(!alumno && iNom>-1 && iApe>-1) alumno = porNombre[tokensNombre(f[iNom]+" "+f[iApe])];
    if(!alumno && iAlu>-1) alumno = porNombre[tokensNombre(f[iAlu])];
    if(!alumno){ noEncontrados++; continue; }
    cambios.push({alumno:alumno, trabajo: iT>-1 ? notaDeCelda(f[iT]) : null, examen: iE>-1 ? notaDeCelda(f[iE]) : null});
  }
  if(!cambios.length){ toast("No se encontró ningún alumno del curso en el archivo (se busca por DNI o por nombre y apellido).","err",6000); return; }

  var ok = 0, fallos = 0;
  for(var j=0;j<cambios.length;j++){
    var c = cambios[j], patch = {};
    var insc = db.inscripciones.find(function(x){ return x.dni===c.alumno.dni && x.cursoId===cursoId; });
    if(!insc) continue;
    if(c.trabajo!==null) patch.trabajo_final = c.trabajo;
    if(c.examen!==null) patch.examen_final = c.examen;
    try{
      await sbUpdate("inscripciones", {dni:c.alumno.dni, curso_id:cursoId}, patch);
      if(c.trabajo!==null) insc.trabajoFinal = c.trabajo;
      if(c.examen!==null) insc.examenFinal = c.examen;
      ok++;
    }catch(err){ fallos++; }
  }
  renderMonitorTable();
  toast("Importación: "+ok+" alumnos actualizados" + (noEncontrados? ", "+noEncontrados+" filas sin coincidencia":"") + (fallos? ", "+fallos+" con error":"") + ".", fallos?"err":"ok", 6000);
}

document.addEventListener("change", function(e){
  if(e.target && e.target.id === "filtro-estado-final"){
    monitorViewState.estadoFinal = e.target.value;
    renderMonitorTable();
    return;
  }
  if(e.target && e.target.id === "file-importar-notas"){
    var f = e.target.files && e.target.files[0];
    e.target.value = "";
    if(f) importarNotas(f);
  }
});

// ---------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------
function setupLogin(){
  var form = document.getElementById("login-form");
  form.addEventListener("submit", function(e){
    e.preventDefault();
    var dni = document.getElementById("login-dni").value;
    var celular = document.getElementById("login-celular").value;
    var ok = attemptLogin(dni, celular);
    var err = document.getElementById("login-error");
    if(ok){
      err.classList.remove("show");
      form.reset();
      resolveVistaAndRoute();
    } else {
      err.textContent = "Usuario o clave incorrectos.";
      err.classList.add("show");
    }
  });
}

// ---------------------------------------------------------------------
// Tiempo real: cualquier cambio en Supabase refresca a todos los dispositivos
// ---------------------------------------------------------------------
var refreshTimer = null, refreshAsisTimer = null, ultimaInteraccion = 0;
// No refrescar la pantalla justo mientras la persona está tocando algo (evita taps perdidos).
document.addEventListener("pointerdown", function(){ ultimaInteraccion = Date.now(); }, true);
function cuandoLibre(fn){
  var espera = 600 - (Date.now() - ultimaInteraccion);
  if(espera > 0) setTimeout(function(){ cuandoLibre(fn); }, espera); else fn();
}
function scheduleRefresh(){
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(function(){
    cuandoLibre(async function(){
      var ok = await fetchAll();
      if(ok) route();
    });
  }, 500);
}
// Cambios de asistencia (los más frecuentes): se vuelve a leer solo esa tabla y se actualiza solo el contenido.
function scheduleRefreshAsistencia(){
  clearTimeout(refreshAsisTimer);
  refreshAsisTimer = setTimeout(function(){
    cuandoLibre(async function(){
      var ok = await fetchAsistencia();
      if(ok) refrescarPorAsistencia();
    });
  }, 500);
}
function refrescarPorAsistencia(){
  var user = currentUser();
  if(!user) return;
  var vista = session.vista || user.rol;
  if(vista === "monitor"){
    if(document.getElementById("monitor-content")) renderMonitorTable();
  } else if(vista === "estudiante"){
    if(document.getElementById("alumno-content")) renderAlumnoContent(user);
  } else if(vista === "admin"){
    var foco = document.activeElement;
    var usandoControl = foco && /^(SELECT|INPUT|TEXTAREA)$/.test(foco.tagName) && document.getElementById("admin-content") && document.getElementById("admin-content").contains(foco);
    if(adminViewState.tab === "dashboard" && !usandoControl) renderAdminTab();
    else if(adminViewState.tab === "intercesion" && document.getElementById("ic-content")) renderAdminIntercesionTable();
  }
}
function subscribeRealtime(){
  supabase.channel("edl-realtime")
    .on("postgres_changes", {event:"*", schema:"public", table:"usuarios"}, scheduleRefresh)
    .on("postgres_changes", {event:"*", schema:"public", table:"trimestres"}, scheduleRefresh)
    .on("postgres_changes", {event:"*", schema:"public", table:"cursos"}, scheduleRefresh)
    .on("postgres_changes", {event:"*", schema:"public", table:"inscripciones"}, scheduleRefresh)
    .on("postgres_changes", {event:"*", schema:"public", table:"asistencia"}, scheduleRefreshAsistencia)
    .subscribe();
}

// ---------------------------------------------------------------------
// Pantallas de carga / error de conexión
// ---------------------------------------------------------------------
function showScreen(id){
  ["screen-loading","screen-conn-error","screen-login","screen-vista-selector","screen-app"].forEach(function(s){
    var el = document.getElementById(s);
    if(el) el.classList.add("hidden");
  });
  document.getElementById(id).classList.remove("hidden");
}
function renderSetupNeeded(){
  document.getElementById("screen-conn-error").innerHTML =
    '<div class="conn-error-box">' +
      '<h2>Falta configurar Supabase</h2>' +
      '<p>Edite el archivo <code>config.js</code> con la URL y la clave "anon" de su proyecto de Supabase, luego recargue esta página.</p>' +
      '<ol>' +
        '<li>Cree un proyecto en supabase.com</li>' +
        '<li>Ejecute <code>schema.sql</code> en el SQL Editor de Supabase</li>' +
        '<li>Copie "Project URL" y "anon public key" desde Project Settings → API</li>' +
        '<li>Péguelos en <code>config.js</code></li>' +
      '</ol>' +
    '</div>';
  showScreen("screen-conn-error");
}
function renderConnError(){
  document.getElementById("screen-conn-error").innerHTML =
    '<div class="conn-error-box">' +
      '<h2>No se pudo conectar</h2>' +
      '<p>No se pudieron cargar los datos desde Supabase. Verifique su conexión a internet y que la URL/clave en <code>config.js</code> sean correctas.</p>' +
      '<button class="btn conn-retry-btn" id="btn-retry">Reintentar</button>' +
    '</div>';
  showScreen("screen-conn-error");
  document.getElementById("btn-retry").addEventListener("click", init);
}

// ---------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------
async function init(){
  showScreen("screen-loading");
  initSupabaseClient();
  if(!configOk){ renderSetupNeeded(); return; }
  var ok = await fetchAll();
  if(!ok){ renderConnError(); return; }
  loadSession();
  setupLogin();
  subscribeRealtime();
  resolveVistaAndRoute();
}

if(document.readyState === "loading"){
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}

})();
