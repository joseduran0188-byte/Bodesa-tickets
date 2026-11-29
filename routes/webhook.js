const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const XLSX = require('xlsx');
const {
  randomUUID,
  timingSafeEqual,
  createHash
} = require('crypto');

const {
  clasificarActividad,
  detectarPrioridad
} = require('../lib/clasificador-actividades');

const router = express.Router();

// ========================================
// CONFIGURACIÓN
// ========================================

const BUCKET_ADJUNTOS = 'activity-attachments';
const DIAGNOSTICO_WEBHOOK = true;

const MAX_ADJUNTOS = 100;
const MAX_ADJUNTO_BYTES = 2 * 1024 * 1024;
const MAX_JSON_BYTES = Math.floor(3.2 * 1024 * 1024);
const MAX_ADJUNTO_DIRECT_BYTES = 50 * 1024 * 1024;

const MAX_TUS_CHUNK_BYTES = 6 * 1024 * 1024;

const PRIORIDADES_VALIDAS = [
  'baja',
  'media',
  'alta',
  'urgente'
];

let supabaseAdmin = null;

// ========================================
// SUPABASE
// ========================================

function getSupabaseAdmin() {
  if (supabaseAdmin) return supabaseAdmin;

  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    throw new Error('Faltan credenciales de Supabase.');
  }

  supabaseAdmin = createClient(url, key, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false
    }
  });

  return supabaseAdmin;
}

// ========================================
// UTILIDADES GENERALES
// ========================================

function textoOpcional(value) {
  if (value === undefined || value === null) return null;

  const texto = String(value).trim();
  return texto || null;
}

function validarSecreto(recibido) {
  const esperado = process.env.WEBHOOK_SECRET;

  if (
    typeof recibido !== 'string' ||
    typeof esperado !== 'string' ||
    !esperado
  ) {
    return false;
  }

  const a = Buffer.from(recibido, 'utf8');
  const b = Buffer.from(esperado, 'utf8');

  if (a.length !== b.length) return false;

  return timingSafeEqual(a, b);
}

function obtenerFecha(value) {
  if (!value) return new Date().toISOString();

  const fecha = new Date(value);

  return Number.isNaN(fecha.getTime())
    ? null
    : fecha.toISOString();
}

function normalizarNombreArchivo(nombre) {
  return String(nombre || 'archivo')
    .replace(/[\/\\]/g, '_')
    .replace(/[\u0000-\u001F]/g, '')
    .trim()
    .slice(0, 255) || 'archivo';
}

function obtenerExtension(nombre) {
  const partes = String(nombre || '').split('.');

  const extension = partes.length > 1
    ? partes.pop().toLowerCase().replace(/[^a-z0-9]/g, '')
    : '';

  return extension || 'bin';
}

function normalizarContentId(value) {
  const cid = textoOpcional(value);
  if (!cid) return null;

  return cid
    .replace(/^<|>$/g, '')
    .trim() || null;
}

function normalizarMime(value) {
  return String(value || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

function esVerdadero(value) {
  return value === true ||
    value === 1 ||
    String(value).toLowerCase() === 'true';
}

function validarTamanoSolicitud(payload) {
  const bytes = Buffer.byteLength(
    JSON.stringify(payload || {}),
    'utf8'
  );

  return {
    bytes,
    valido: bytes <= MAX_JSON_BYTES
  };
}

function sha256Buffer(buffer) {
  return createHash('sha256')
    .update(buffer)
    .digest('hex');
}

function validarSha256(value) {
  return typeof value === 'string' &&
    /^[a-f0-9]{64}$/i.test(value);
}

// ========================================
// EXTRAER CUERPO DEL CORREO
// ========================================

function obtenerContenidoCorreo(payload, tipo) {
  const body = payload.body;

  const contentType = typeof body?.contentType === 'string'
    ? body.contentType.toLowerCase()
    : '';

  const esHtml = contentType.includes('html');

  const esTexto =
    contentType.includes('text') ||
    contentType.includes('plain');

  if (tipo === 'html') {
    const candidatosHtml = [
      payload.body_html,
      payload.html_body,
      payload.bodyHtml,
      payload.html,
      esHtml && typeof body?.content === 'string'
        ? body.content
        : null
    ];

    for (const candidato of candidatosHtml) {
      if (
        typeof candidato === 'string' &&
        candidato.trim()
      ) {
        return candidato;
      }
    }

    return null;
  }

  const candidatosTexto = [
    payload.body_plain,
    payload.body_text,
    payload.bodyPlain,
    payload.text,
    esTexto && !esHtml && typeof body?.content === 'string'
      ? body.content
      : null,
    payload.body_preview,
    payload.observations
  ];

  for (const candidato of candidatosTexto) {
    if (
      typeof candidato === 'string' &&
      candidato.trim()
    ) {
      return candidato;
    }
  }

  if (typeof body === 'string' && body.trim()) {
    return body;
  }

  return null;
}

// ========================================
// REMITENTE ORIGINAL
// ========================================

function extraerRemitente(payload) {
  let nombre =
    payload.from_name ||
    payload.sender_name ||
    payload.requester_name ||
    null;

  let email =
    payload.from_email ||
    payload.sender_email ||
    payload.requester_email ||
    null;

  const remitente =
    payload.original_sender ||
    payload.sender ||
    payload.from ||
    null;

  if (remitente && typeof remitente === 'object') {
    nombre = nombre ||
      remitente.name ||
      remitente.displayName ||
      remitente.display_name;

    email = email ||
      remitente.email ||
      remitente.address ||
      remitente.emailAddress?.address;
  }

  if (typeof remitente === 'string') {
    const coincidencia = remitente.match(
      /^(.*?)\s*<([^<>@\s]+@[^<>@\s]+)>$/
    );

    if (coincidencia) {
      nombre = nombre || coincidencia[1]
        .replace(/^["']|["']$/g, '')
        .trim();

      email = email || coincidencia[2].trim();
    } else {
      const correo = remitente.match(
        /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i
      );

      if (correo) email = email || correo[0];
    }
  }

  if (email) {
    email = String(email).trim().toLowerCase();
  }

  return {
    name: textoOpcional(nombre),
    email: textoOpcional(email)
  };
}

// ========================================
// IDENTIFICADORES DEL MENSAJE
// ========================================

function obtenerIdentificadorMensaje(payload) {
  return textoOpcional(
    payload.gmail_message_id ||
    payload.message_id ||
    payload.original_message_id ||
    payload.originalMessageId
  );
}

// ========================================
// NORMALIZAR ADJUNTOS LEGACY
// ========================================

function normalizarAdjunto(att) {
  if (!att || typeof att !== 'object') return null;

  const contentBytes =
    att.contentBytes ??
    att.ContentBytes ??
    att.content ??
    att.data;

  const contentId = normalizarContentId(
    att.contentId ??
    att.ContentId ??
    att.content_id ??
    att.contentID
  );

  const disposition = String(
    att.contentDisposition ??
    att.ContentDisposition ??
    att.content_disposition ??
    att.disposition ??
    ''
  ).toLowerCase();

  const inlineDeclarado =
    esVerdadero(att.isInline) ||
    esVerdadero(att.IsInline) ||
    esVerdadero(att.is_inline) ||
    disposition.startsWith('inline');

  return {
    name: textoOpcional(
      att.name ??
      att.Name ??
      att.filename ??
      att.fileName ??
      att.file_name
    ),

    contentBytes: typeof contentBytes === 'string'
      ? contentBytes
      : null,

    contentType: textoOpcional(
      att.contentType ??
      att.ContentType ??
      att.mimeType ??
      att.mime_type ??
      att.type
    ),

    contentDisposition: disposition || null,
    isInline: inlineDeclarado || Boolean(contentId),
    contentId
  };
}

// ========================================
// BASE64 LEGACY
// ========================================

function decodificarAdjunto(contenido) {
  if (typeof contenido !== 'string' || !contenido.trim()) {
    throw new Error('Contenido Base64 vacío.');
  }

  let base64 = contenido.trim();

  if (/^data:[^,]*;base64,/i.test(base64)) {
    base64 = base64.substring(base64.indexOf(',') + 1);
  }

  base64 = base64
    .replace(/\s/g, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .replace(/=+$/, '');

  if (
    !base64 ||
    !/^[A-Za-z0-9+/]+$/.test(base64) ||
    base64.length % 4 === 1
  ) {
    throw new Error('Base64 inválido o incompleto.');
  }

  const completo =
    base64 + '='.repeat((4 - base64.length % 4) % 4);

  const buffer = Buffer.from(completo, 'base64');

  if (!buffer.length) {
    throw new Error('Archivo vacío.');
  }

  if (
    buffer.toString('base64').replace(/=+$/, '') !== base64
  ) {
    throw new Error('No se pudo verificar el Base64.');
  }

  if (buffer.length > MAX_ADJUNTO_BYTES) {
    throw new Error(
      'El archivo supera el límite del flujo anterior de 2 MiB.'
    );
  }

  return buffer;
}

// ========================================
// MIME
// ========================================

function detectarMimePorFirma(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return null;
  }

  if (
    buffer[0] === 0xFF &&
    buffer[1] === 0xD8 &&
    buffer[2] === 0xFF
  ) {
    return 'image/jpeg';
  }

  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([
      0x89, 0x50, 0x4E, 0x47,
      0x0D, 0x0A, 0x1A, 0x0A
    ]))
  ) {
    return 'image/png';
  }

  const firma = buffer.subarray(0, 6).toString('ascii');

  if (firma === 'GIF87a' || firma === 'GIF89a') {
    return 'image/gif';
  }

  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }

  return null;
}

function obtenerMimeType(att, nombre, buffer) {
  const detectado = detectarMimePorFirma(buffer);
  if (detectado) return detectado;

  const recibido = textoOpcional(att?.contentType);

  if (recibido && /^[\w.+-]+\/[\w.+-]+$/.test(recibido)) {
    return recibido.toLowerCase();
  }

  const tipos = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
    avif: 'image/avif',
    pdf: 'application/pdf',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
    xls: 'application/vnd.ms-excel',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    doc: 'application/msword',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ppt: 'application/vnd.ms-powerpoint',
    csv: 'text/csv',
    txt: 'text/plain',
    zip: 'application/zip'
  };

  return tipos[obtenerExtension(nombre)] ||
    'application/octet-stream';
}

// ========================================
// EXCEL
// ========================================

function normalizarEncabezado(valor = '') {
  return String(valor ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u00A0\u202F\u2007]/g, ' ')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function analizarBuffersExcel(archivos = []) {
  const codigosUnicos = new Set();
  const archivosLeidos = [];
  const errores = [];
  const diagnostico = [];

  let estructuraEncontrada = false;

  const encabezadosValidos = [
    'CODIGOSAP',
    'CODIGODESAP',
    'CODIGOPRODUCTO'
  ];

  for (const archivo of archivos) {
    const nombre = archivo.name;
    const buffer = archivo.buffer;

    if (!nombre || !Buffer.isBuffer(buffer)) continue;

    const extension = obtenerExtension(nombre);

    if (!['xlsx', 'xlsm', 'xls'].includes(extension)) {
      continue;
    }

    try {
      const workbook = XLSX.read(buffer, {
        type: 'buffer',
        cellDates: false
      });

      const diagnosticoArchivo = {
        archivo: nombre,
        hojas: [],
        total_codigos_unicos_archivo: 0
      };

      const codigosArchivo = new Set();

      for (const nombreHoja of workbook.SheetNames) {
        const filas = XLSX.utils.sheet_to_json(
          workbook.Sheets[nombreHoja],
          {
            header: 1,
            defval: '',
            raw: false,
            blankrows: false
          }
        );

        const resultadoHoja = {
          nombre: nombreHoja,
          encabezado_encontrado: false,
          fila_encabezado: null,
          columna_codigo: null,
          codigos_detectados: 0
        };

        let filaEncabezado = -1;
        let columnaCodigo = -1;

        for (let i = 0; i < Math.min(filas.length, 30); i++) {
          const indice = (filas[i] || []).findIndex(celda =>
            encabezadosValidos.includes(
              normalizarEncabezado(celda)
            )
          );

          if (indice !== -1) {
            filaEncabezado = i;
            columnaCodigo = indice;
            break;
          }
        }

        if (filaEncabezado === -1) {
          diagnosticoArchivo.hojas.push(resultadoHoja);
          continue;
        }

        estructuraEncontrada = true;
        resultadoHoja.encabezado_encontrado = true;
        resultadoHoja.fila_encabezado = filaEncabezado + 1;
        resultadoHoja.columna_codigo = columnaCodigo + 1;

        for (let i = filaEncabezado + 1; i < filas.length; i++) {
          const valor = String(
            filas[i]?.[columnaCodigo] ?? ''
          ).trim();

          if (!valor) continue;

          const codigo = normalizarEncabezado(valor);

          if (
            !codigo ||
            ['CODIGOSAP', 'TOTAL', 'NA', 'NC', 'SC'].includes(codigo) ||
            !/\d/.test(codigo)
          ) {
            continue;
          }

          const anterior = codigosArchivo.size;

          codigosArchivo.add(codigo);
          codigosUnicos.add(codigo);

          if (codigosArchivo.size > anterior) {
            resultadoHoja.codigos_detectados++;
          }
        }

        diagnosticoArchivo.hojas.push(resultadoHoja);
      }

      diagnosticoArchivo.total_codigos_unicos_archivo =
        codigosArchivo.size;

      archivosLeidos.push(nombre);
      diagnostico.push(diagnosticoArchivo);

    } catch (error) {
      errores.push({
        archivo: nombre,
        error: error.message
      });
    }
  }

  return {
    quantity: estructuraEncontrada ? codigosUnicos.size : null,
    quantity_source: estructuraEncontrada ? 'excel' : null,
    estructura_encontrada: estructuraEncontrada,
    archivos_leidos: archivosLeidos,
    errores,
    diagnostico
  };
}

function contarModelosExcel(attachments = []) {
  const archivos = [];

  for (const original of attachments) {
    const att = normalizarAdjunto(original);

    if (!att?.name || !att.contentBytes) continue;

    const extension = obtenerExtension(att.name);

    if (!['xlsx', 'xlsm', 'xls'].includes(extension)) {
      continue;
    }

    try {
      archivos.push({
        name: att.name,
        buffer: decodificarAdjunto(att.contentBytes)
      });
    } catch (error) {
      archivos.push({
        name: att.name,
        error: error.message
      });
    }
  }

  const resultado = analizarBuffersExcel(
    archivos.filter(a => Buffer.isBuffer(a.buffer))
  );

  for (const archivo of archivos) {
    if (archivo.error) {
      resultado.errores.push({
        archivo: archivo.name,
        error: archivo.error
      });
    }
  }

  return resultado;
}

// ========================================
// STORAGE: FUNCIONES COMPARTIDAS
// ========================================

async function obtenerAdjuntosExistentes(activityId) {
  const { data, error } = await getSupabaseAdmin()
    .from('activity_attachments')
    .select(`
      id,
      file_name,
      file_path,
      file_size,
      mime_type,
      is_inline,
      content_id
    `)
    .eq('activity_id', activityId);

  if (error) {
    throw new Error(
      'Error consultando adjuntos: ' + error.message
    );
  }

  return data || [];
}

async function descargarObjetoStorage(filePath) {
  const { data, error } = await getSupabaseAdmin()
    .storage
    .from(BUCKET_ADJUNTOS)
    .download(filePath);

  if (error || !data) {
    throw new Error(
      'No se pudo descargar/verificar el objeto: ' +
      (error?.message || filePath)
    );
  }

  return Buffer.from(await data.arrayBuffer());
}

async function objetoStorageCoincide(filePath, bufferEsperado) {
  if (!filePath) return false;

  try {
    const buffer = await descargarObjetoStorage(filePath);
    return buffer.equals(bufferEsperado);
  } catch (_) {
    return false;
  }
}

// ========================================
// STORAGE LEGACY: GUARDAR BASE64
// ========================================

async function procesarAdjuntos(activityId, attachments = []) {
  const db = getSupabaseAdmin();

  const resultados = {
    total: attachments.length,
    exitosos: 0,
    fallidos: 0,
    errores: []
  };

  const existentes = await obtenerAdjuntosExistentes(activityId);
  const utilizados = new Set();

  for (const original of attachments) {
    const att = normalizarAdjunto(original);

    try {
      if (!att || !att.name || !att.contentBytes) {
        throw new Error(
          'Adjunto sin nombre o contenido Base64.'
        );
      }

      const nombre = normalizarNombreArchivo(att.name);
      const buffer = decodificarAdjunto(att.contentBytes);
      const mimeType = obtenerMimeType(att, nombre, buffer);

      let encontrado = false;

      for (let i = 0; i < existentes.length; i++) {
        if (utilizados.has(i)) continue;

        const existente = existentes[i];

        if (
          existente.file_name !== nombre ||
          Number(existente.file_size) !== buffer.length ||
          normalizarMime(existente.mime_type) !== normalizarMime(mimeType) ||
          Boolean(existente.is_inline) !== Boolean(att.isInline) ||
          normalizarContentId(existente.content_id) !== att.contentId
        ) {
          continue;
        }

        const coincide = await objetoStorageCoincide(
          existente.file_path,
          buffer
        );

        if (coincide) {
          utilizados.add(i);
          encontrado = true;
          resultados.exitosos++;
          break;
        }
      }

      if (encontrado) continue;

      const storagePath =
        `${activityId}/${randomUUID()}.${obtenerExtension(nombre)}`;

      const { error: uploadError } = await db.storage
        .from(BUCKET_ADJUNTOS)
        .upload(storagePath, buffer, {
          contentType: mimeType,
          cacheControl: '3600',
          upsert: false
        });

      if (uploadError) {
        throw new Error(
          'Error subiendo archivo: ' + uploadError.message
        );
      }

      const verificado = await objetoStorageCoincide(
        storagePath,
        buffer
      );

      if (!verificado) {
        throw new Error(
          'El archivo almacenado no coincide con el original.'
        );
      }

      const { data: metadata, error: insertError } = await db
        .from('activity_attachments')
        .insert({
          activity_id: activityId,
          file_name: nombre,
          file_path: storagePath,
          file_size: buffer.length,
          mime_type: mimeType,
          is_inline: att.isInline,
          content_id: att.contentId
        })
        .select(`
          id,
          file_name,
          file_path,
          file_size,
          mime_type,
          is_inline,
          content_id
        `)
        .single();

      if (insertError) {
        throw new Error(
          'Archivo almacenado, pero falló el registro de metadatos: ' +
          insertError.message
        );
      }

      existentes.push(metadata);
      utilizados.add(existentes.length - 1);
      resultados.exitosos++;

      console.log('ARCHIVO GUARDADO:', {
        activityId,
        nombre,
        mimeType,
        bytes: buffer.length,
        isInline: att.isInline,
        contentId: att.contentId
      });

    } catch (error) {
      resultados.fallidos++;

      resultados.errores.push({
        archivo: att?.name || 'Archivo sin nombre',
        error: error.message
      });

      console.error(
        'ERROR GUARDANDO ADJUNTO:',
        att?.name,
        error.message
      );
    }
  }

  return resultados;
}

// ========================================
// HISTORIAL
// ========================================

async function asegurarHistorial(
  activityId,
  clasificacion,
  operationalTags,
  quantity
) {
  const db = getSupabaseAdmin();

  const { data, error } = await db
    .from('activity_history')
    .select('activity_id')
    .eq('activity_id', activityId)
    .eq('action', 'creada_por_correo')
    .limit(1);

  if (error) {
    console.error('ERROR CONSULTANDO HISTORIAL:', error);
    return false;
  }

  if (data?.length) return true;

  const comments =
    `Ingresada desde Outlook. ` +
    `Categoría: ${clasificacion.catalog_category || 'Sin categoría'}. ` +
    `Tipo: ${clasificacion.activity_type || 'Sin tipo'}. ` +
    `Etiquetas: ${operationalTags.join(', ') || 'Ninguna'}. ` +
    `Modelos: ${quantity ?? 'No detectados'}.`;

  const { error: insertError } = await db
    .from('activity_history')
    .insert({
      activity_id: activityId,
      action: 'creada_por_correo',
      new_status: 'disponible',
      comments
    });

  if (insertError) {
    console.error('ERROR REGISTRANDO HISTORIAL:', insertError);
    return false;
  }

  return true;
}

// ========================================
// ACTUALIZAR DATOS DEL CORREO
// ========================================

async function actualizarDatosCorreo(activityId, payload, datos) {
  const db = getSupabaseAdmin();
  const remitente = extraerRemitente(payload);
  const actualizacion = {};

  if (datos.bodyHtml !== null) {
    actualizacion.body_html = datos.bodyHtml;
  }

  if (datos.bodyPlain !== null) {
    actualizacion.body_plain = datos.bodyPlain;
  }

  if (datos.threadId) {
    actualizacion.thread_id = datos.threadId;
  }

  if (datos.originalMessageId) {
    actualizacion.original_message_id = datos.originalMessageId;
  }

  if (remitente.name) {
    actualizacion.requester_name = remitente.name;
  }

  if (remitente.email) {
    actualizacion.requester_email = remitente.email;
  }

  console.log('VERIFICACIÓN REMITENTE RECIBIDO:', {
    activityId,
    requester_name: remitente.name,
    requester_email: remitente.email,
    campos_actualizados: {
      requester_name: Boolean(actualizacion.requester_name),
      requester_email: Boolean(actualizacion.requester_email)
    }
  });

  if (Object.keys(actualizacion).length === 0) return true;

  const { data, error } = await db
    .from('activities')
    .update(actualizacion)
    .eq('id', activityId)
    .select('id, requester_name, requester_email')
    .maybeSingle();

  if (error) {
    console.error('ERROR ACTUALIZANDO CORREO:', error);
    return false;
  }

  if (!data?.id) {
    console.error(
      'No se confirmó la actualización de la actividad:',
      activityId
    );
    return false;
  }

  console.log('REMITENTE GUARDADO Y CONFIRMADO:', {
    activityId: data.id,
    requester_name: data.requester_name,
    requester_email: data.requester_email
  });

  return Boolean(
    (!remitente.name || data.requester_name === remitente.name) &&
    (!remitente.email || data.requester_email === remitente.email)
  );
}

// ========================================
// RESPUESTA LEGACY
// ========================================

function responderRecepcion({
  res,
  status = 200,
  activityId,
  duplicate = false,
  attachments,
  historyRegistered,
  emailDataUpdated,
  message,
  extra = {}
}) {
  const received = attachments.total;
  const stored = attachments.exitosos;
  const failed = attachments.fallidos;

  const complete =
    historyRegistered === true &&
    emailDataUpdated === true &&
    received === stored &&
    failed === 0;

  return res.status(status).json({
    ok: complete,
    complete,
    activity_id: activityId,
    id: activityId,
    duplicate,

    message: complete
      ? message
      : 'Recepción incompleta. El mensaje debe reintentarse.',

    attachments: {
      received,
      stored,
      failed,
      errors: attachments.errores,
      total: received,
      exitosos: stored,
      fallidos: failed,
      errores: attachments.errores
    },

    history_registered: historyRegistered === true,
    email_data_updated: emailDataUpdated === true,

    ...extra
  });
}

// ========================================
// COMPLETAR ACTIVIDAD EXISTENTE LEGACY
// ========================================

async function completarActividadExistente({
  res,
  activityId,
  attachments,
  payload,
  datosCorreo,
  message
}) {
  const datosActualizados = await actualizarDatosCorreo(
    activityId,
    payload,
    datosCorreo
  );

  const resultadoAdjuntos = await procesarAdjuntos(
    activityId,
    attachments
  );

  const db = getSupabaseAdmin();

  const { data: activity, error } = await db
    .from('activities')
    .select(`
      id,
      activity_type,
      catalog_category,
      operational_tags,
      quantity
    `)
    .eq('id', activityId)
    .maybeSingle();

  if (error || !activity) {
    console.error('ERROR RECUPERANDO ACTIVIDAD:', error);

    return res.status(500).json({
      ok: false,
      complete: false,
      activity_id: activityId,
      error: 'No se pudo recuperar la actividad existente.'
    });
  }

  const clasificacion = {
    activity_type: activity.activity_type,
    catalog_category: activity.catalog_category
  };

  const historyRegistered = await asegurarHistorial(
    activityId,
    clasificacion,
    Array.isArray(activity.operational_tags)
      ? activity.operational_tags
      : [],
    activity.quantity
  );

  return responderRecepcion({
    res,
    status: 200,
    activityId,
    duplicate: true,
    attachments: resultadoAdjuntos,
    historyRegistered,
    emailDataUpdated: datosActualizados,
    message
  });
}

// ========================================
// DATOS COMPARTIDOS PARA NUEVA ACTIVIDAD
// ========================================

function construirDatosActividad(payload) {
  const title =
    textoOpcional(payload.subject) || '(Sin asunto)';

  if (title.length > 500) {
    throw new Error('El asunto supera los 500 caracteres.');
  }

  const messageId = obtenerIdentificadorMensaje(payload);

  if (!messageId) {
    throw new Error('Falta el identificador único del mensaje.');
  }

  const receivedAt = obtenerFecha(payload.received_at);

  if (!receivedAt) {
    throw new Error('Fecha de recepción inválida.');
  }

  const bodyHtml = obtenerContenidoCorreo(payload, 'html');
  const bodyPlain = obtenerContenidoCorreo(payload, 'plain');

  const threadId = textoOpcional(
    payload.thread_id || payload.gmail_thread_id
  );

  const originalMessageId = textoOpcional(
    payload.original_message_id || payload.originalMessageId
  );

  const remitente = extraerRemitente(payload);

  return {
    title,
    messageId,
    receivedAt,
    bodyHtml,
    bodyPlain,
    threadId,
    originalMessageId,
    remitente
  };
}

function construirClasificacion(
  payload,
  title,
  bodyPlain,
  bodyHtml,
  attachments
) {
  const bodyClasificacion =
    bodyPlain ||
    payload.body_preview ||
    payload.observations ||
    bodyHtml ||
    '';

  const clasificacion = clasificarActividad({
    subject: title,
    body: bodyClasificacion,
    attachments
  });

  const operationalTags = Array.isArray(
    clasificacion.operational_tags
  ) ? clasificacion.operational_tags : [];

  const prioridadDetectada = detectarPrioridad({
    subject: title,
    body: bodyClasificacion
  });

  const prioridadRecibida = String(
    payload.priority || ''
  ).toLowerCase();

  const priority =
    prioridadDetectada !== 'media'
      ? prioridadDetectada
      : PRIORIDADES_VALIDAS.includes(prioridadRecibida)
        ? prioridadRecibida
        : 'media';

  return {
    clasificacion,
    operationalTags,
    priority,
    bodyClasificacion
  };
}

function obtenerCantidadPayload(payload) {
  if (
    payload.quantity === undefined ||
    payload.quantity === null ||
    String(payload.quantity).trim() === ''
  ) {
    return {
      quantity: null,
      quantitySource: null
    };
  }

  const cantidad = Number(payload.quantity);

  if (!Number.isInteger(cantidad) || cantidad < 0) {
    return {
      quantity: null,
      quantitySource: null
    };
  }

  return {
    quantity: cantidad,
    quantitySource: 'payload'
  };
}

async function buscarActividadPorMensaje(messageId) {
  const { data, error } = await getSupabaseAdmin()
    .from('activities')
    .select('id')
    .eq('source_type', 'outlook')
    .eq('source_email_id', messageId)
    .maybeSingle();

  if (error) throw error;

  return data || null;
}

async function crearORecuperarActividad(
  payload,
  attachmentsForClassification = []
) {
  const db = getSupabaseAdmin();

  const datos = construirDatosActividad(payload);

  const existente = await buscarActividadPorMensaje(
    datos.messageId
  );

  if (existente) {
    const actualizada = await actualizarDatosCorreo(
      existente.id,
      payload,
      datos
    );

    if (!actualizada) {
      throw new Error(
        'No se pudieron actualizar los datos del correo existente.'
      );
    }

    return {
      activityId: existente.id,
      duplicate: true,
      datos
    };
  }

  const {
    clasificacion,
    operationalTags,
    priority
  } = construirClasificacion(
    payload,
    datos.title,
    datos.bodyPlain,
    datos.bodyHtml,
    attachmentsForClassification
  );

  const cantidadPayload = obtenerCantidadPayload(payload);

  const activity = {
    source_type: 'outlook',
    source_email_id: datos.messageId,

    original_message_id: datos.originalMessageId,
    thread_id: datos.threadId,

    title: datos.title,

    requester_name: datos.remitente.name,
    requester_email: datos.remitente.email,

    body_html: datos.bodyHtml,
    body_plain: datos.bodyPlain,

    quantity: cantidadPayload.quantity,
    quantity_source: cantidadPayload.quantitySource,

    priority,

    activity_type: clasificacion.activity_type,
    catalog_category: clasificacion.catalog_category,

    classification_status: clasificacion.classification_status,
    classification_confidence: clasificacion.classification_confidence,
    matched_terms: clasificacion.matched_terms,
    operational_tags: operationalTags,

    observations:
      textoOpcional(payload.observations) ||
      textoOpcional(datos.bodyPlain) ||
      textoOpcional(payload.body_preview) ||
      null,

    status: 'disponible',
    received_at: datos.receivedAt
  };

  const { data: created, error: insertError } = await db
    .from('activities')
    .insert(activity)
    .select('id')
    .single();

  if (insertError) {
    if (insertError.code === '23505') {
      const duplicate = await buscarActividadPorMensaje(
        datos.messageId
      );

      if (duplicate) {
        const actualizada = await actualizarDatosCorreo(
          duplicate.id,
          payload,
          datos
        );

        if (!actualizada) {
          throw new Error(
            'No se pudieron actualizar los datos de la actividad recuperada.'
          );
        }

        return {
          activityId: duplicate.id,
          duplicate: true,
          datos
        };
      }
    }

    throw insertError;
  }

  return {
    activityId: created.id,
    duplicate: false,
    datos
  };
}

// ========================================
// MANIFEST DE CARGA DIRECTA
// ========================================

function normalizarElementoManifest(item, index) {
  if (!item || typeof item !== 'object') {
    throw new Error(`Manifest inválido en posición ${index}.`);
  }

  const name = normalizarNombreArchivo(
    item.name || item.filename || item.fileName
  );

  const size = Number(item.size);
  const sha256 = String(item.sha256 || '').toLowerCase();

  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`Tamaño inválido para ${name}.`);
  }

  if (size > MAX_ADJUNTO_DIRECT_BYTES) {
    throw new Error(`${name} supera el límite de 50 MB.`);
  }

  if (!validarSha256(sha256)) {
    throw new Error(`SHA-256 inválido para ${name}.`);
  }

  const manifestIndex =
    Number.isInteger(Number(item.index))
      ? Number(item.index)
      : index;

  if (manifestIndex < 0 || manifestIndex >= MAX_ADJUNTOS) {
    throw new Error(`Índice inválido para ${name}.`);
  }

  const contentDisposition = textoOpcional(
    item.contentDisposition ??
    item.content_disposition
  );

  const contentId = normalizarContentId(
    item.contentId ??
    item.content_id
  );

  const isInline =
    esVerdadero(item.isInline) ||
    esVerdadero(item.is_inline) ||
    Boolean(
      (contentDisposition &&
        contentDisposition.toLowerCase().startsWith('inline')) ||
      contentId
    );

  const contentType = textoOpcional(
    item.contentType ||
    item.mimeType ||
    item.mime_type
  ) || 'application/octet-stream';

  return {
    index: manifestIndex,
    name,
    size,
    sha256,
    contentType,
    contentDisposition,
    isInline,
    contentId
  };
}

function obtenerManifest(payload) {
  const manifest =
    payload.manifest ||
    payload.attachments_manifest ||
    payload.files ||
    [];

  if (!Array.isArray(manifest)) {
    throw new Error('El manifest de archivos debe ser un arreglo.');
  }

  if (manifest.length > MAX_ADJUNTOS) {
    throw new Error(
      `Se supera el máximo de ${MAX_ADJUNTOS} archivos.`
    );
  }

  const normalizados = manifest.map(normalizarElementoManifest);
  const indices = new Set();

  for (const item of normalizados) {
    if (indices.has(item.index)) {
      throw new Error(
        `El índice ${item.index} está duplicado en el manifest.`
      );
    }

    indices.add(item.index);
  }

  return normalizados;
}

// ========================================
// CONFIGURACIÓN TUS
// ========================================

function obtenerHostTus() {
  const supabaseUrl = process.env.SUPABASE_URL;

  if (!supabaseUrl) {
    throw new Error('Falta SUPABASE_URL.');
  }

  const parsed = new URL(supabaseUrl);
  const host = parsed.hostname;

  if (host.endsWith('.supabase.co')) {
    const projectRef = host.split('.')[0];

    return `https://${projectRef}.storage.supabase.co/storage/v1/upload/resumable`;
  }

  if (process.env.SUPABASE_TUS_ENDPOINT) {
    return process.env.SUPABASE_TUS_ENDPOINT;
  }

  throw new Error(
    'No se pudo determinar el endpoint TUS. Configura SUPABASE_TUS_ENDPOINT.'
  );
}

function validarUrlSesionTus(sessionUrl) {
  if (
    typeof sessionUrl !== 'string' ||
    !sessionUrl.trim()
  ) {
    throw new Error('Falta la URL de la sesión TUS.');
  }

  let url;
  let base;

  try {
    url = new URL(sessionUrl);
    base = new URL(obtenerHostTus());
  } catch (_) {
    throw new Error('La URL de la sesión TUS no es válida.');
  }

  if (
    url.protocol !== 'https:' ||
    url.origin !== base.origin ||
    url.username ||
    url.password
  ) {
    throw new Error('La URL de la sesión TUS no está autorizada.');
  }

  const basePath = base.pathname.replace(/\/+$/, '');

  if (
    !url.pathname.startsWith(basePath + '/') ||
    url.pathname.length <= basePath.length + 1
  ) {
    throw new Error('La ruta de la sesión TUS no está autorizada.');
  }

  return url.toString();
}

async function consultarOffsetTus(sessionUrl) {
  const url = validarUrlSesionTus(sessionUrl);

  const respuesta = await fetch(url, {
    method: 'HEAD',
    headers: {
      'Tus-Resumable': '1.0.0',
      'Cache-Control': 'no-cache'
    },
    redirect: 'manual'
  });

  if (!respuesta.ok) {
    throw new Error(
      `Supabase no pudo consultar la sesión TUS. HTTP ${respuesta.status}.`
    );
  }

  const offsetHeader = respuesta.headers.get('Upload-Offset');

  if (
    offsetHeader === null ||
    !/^\d+$/.test(offsetHeader)
  ) {
    throw new Error(
      'Supabase no devolvió un Upload-Offset válido.'
    );
  }

  const offset = Number(offsetHeader);

  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('El Upload-Offset está fuera de rango.');
  }

  return offset;
}

function construirRutaPermanente(activityId, item) {
  const extension = obtenerExtension(item.name);

  return `${activityId}/${item.index}-${item.sha256}.${extension}`;
}

// ========================================
// PREPARAR CARGA DIRECTA
// POST /preparar-adjuntos
// ========================================

router.post('/preparar-adjuntos', async (req, res) => {
  try {
    const payload = req.body || {};

    if (!validarSecreto(payload.secret)) {
      return res.status(401).json({
        ok: false,
        complete: false,
        error: 'No autorizado'
      });
    }

    const tamano = validarTamanoSolicitud(payload);

    if (!tamano.valido) {
      return res.status(413).json({
        ok: false,
        complete: false,
        error: 'Los metadatos superan el límite permitido.',
        request_bytes: tamano.bytes,
        max_bytes: MAX_JSON_BYTES
      });
    }

    const manifest = obtenerManifest(payload);

    const attachmentsForClassification = manifest.map(item => ({
      name: item.name,
      filename: item.name,
      contentType: item.contentType,
      isInline: item.isInline,
      contentId: item.contentId
    }));

    const {
      activityId,
      duplicate,
      datos
    } = await crearORecuperarActividad(
      payload,
      attachmentsForClassification
    );

    const db = getSupabaseAdmin();
    const uploads = [];

    for (const item of manifest) {
      const path = construirRutaPermanente(
        activityId,
        item
      );

      const { data, error } = await db.storage
        .from(BUCKET_ADJUNTOS)
        .createSignedUploadUrl(path, {
          upsert: true
        });

      if (error) {
        throw new Error(
          `No se pudo preparar la carga de ${item.name}: ${error.message}`
        );
      }

      if (!data?.signedUrl || !data?.token) {
        throw new Error(
          `Supabase no devolvió la autorización para ${item.name}.`
        );
      }

      uploads.push({
        index: item.index,
        name: item.name,
        size: item.size,
        sha256: item.sha256,
        contentType: item.contentType,
        contentDisposition: item.contentDisposition,
        isInline: item.isInline,
        contentId: item.contentId,

        bucket: BUCKET_ADJUNTOS,
        path,

        signedUrl: data.signedUrl,
        token: data.token,

        uploadMethod: item.size > MAX_TUS_CHUNK_BYTES
          ? 'tus'
          : 'signed'
      });
    }

    const necesitaTus = uploads.some(
      archivo => archivo.uploadMethod === 'tus'
    );

    const tusEndpoint = necesitaTus
      ? obtenerHostTus()
      : null;

    console.log('CARGA DIRECTA PREPARADA:', {
      activityId,
      duplicate,
      messageId: datos.messageId,
      files: uploads.length
    });

    return res.status(200).json({
      ok: true,
      complete: false,
      ready: true,

      activity_id: activityId,
      duplicate,

      bucket: BUCKET_ADJUNTOS,
      tus_endpoint: tusEndpoint,

      max_file_bytes: MAX_ADJUNTO_DIRECT_BYTES,
      tus_chunk_bytes: MAX_TUS_CHUNK_BYTES,

      uploads
    });

  } catch (error) {
    console.error('ERROR PREPARANDO CARGA DIRECTA:', error);

    return res.status(500).json({
      ok: false,
      complete: false,
      error: 'No se pudo preparar la carga de archivos.',
      detail: process.env.NODE_ENV === 'development'
        ? error.message
        : undefined
    });
  }
});

// ========================================
// CONSULTAR OFFSET TUS
// POST /consultar-tus-offset
// ========================================

router.post('/consultar-tus-offset', async (req, res) => {
  try {
    const payload = req.body || {};

    if (!validarSecreto(payload.secret)) {
      return res.status(401).json({
        ok: false,
        error: 'No autorizado.'
      });
    }

    const sessionUrl = textoOpcional(
      payload.session_url || payload.sessionUrl
    );

    if (!sessionUrl) {
      return res.status(400).json({
        ok: false,
        error: 'Falta session_url.'
      });
    }

    const offset = await consultarOffsetTus(sessionUrl);

    return res.status(200).json({
      ok: true,
      offset
    });

  } catch (error) {
    console.error(
      'ERROR CONSULTANDO OFFSET TUS:',
      error.message
    );

    return res.status(500).json({
      ok: false,
      error: 'No se pudo consultar el avance de la carga TUS.',
      detail: process.env.NODE_ENV === 'development'
        ? error.message
        : undefined
    });
  }
});

// ========================================
// FINALIZAR CARGA DIRECTA
// POST /finalizar-captura
// ========================================

router.post('/finalizar-captura', async (req, res) => {
  try {
    const payload = req.body || {};

    if (!validarSecreto(payload.secret)) {
      return res.status(401).json({
        ok: false,
        complete: false,
        error: 'No autorizado'
      });
    }

    const activityId = textoOpcional(
      payload.activity_id ||
      payload.activityId
    );

    if (!activityId) {
      return res.status(400).json({
        ok: false,
        complete: false,
        error: 'Falta activity_id.'
      });
    }

    const messageId = obtenerIdentificadorMensaje(payload);

    if (!messageId) {
      return res.status(400).json({
        ok: false,
        complete: false,
        activity_id: activityId,
        error: 'Falta el identificador del mensaje que se está finalizando.'
      });
    }

    const manifest = obtenerManifest(payload);
    const db = getSupabaseAdmin();

    const { data: activity, error: activityError } = await db
      .from('activities')
      .select(`
        id,
        source_type,
        source_email_id,
        activity_type,
        catalog_category,
        operational_tags,
        quantity,
        quantity_source
      `)
      .eq('id', activityId)
      .maybeSingle();

    if (activityError) throw activityError;

    if (!activity || activity.source_type !== 'outlook') {
      return res.status(400).json({
        ok: false,
        complete: false,
        activity_id: activityId,
        error: 'La actividad no existe o no corresponde a una recepción de Outlook.'
      });
    }

    if (activity.source_email_id !== messageId) {
      return res.status(409).json({
        ok: false,
        complete: false,
        activity_id: activityId,
        error: 'El identificador del correo no coincide con el de la actividad.'
      });
    }

    const archivosVerificados = [];
    const errores = [];

    let stored = 0;

    // 1. DESCARGAR Y VERIFICAR TODOS LOS OBJETOS.
    // No se elimina ningún objeto si algo falla.

    for (const item of manifest) {
      try {
        const path = construirRutaPermanente(
          activityId,
          item
        );

        const buffer = await descargarObjetoStorage(path);

        if (buffer.length !== item.size) {
          throw new Error(
            `Tamaño incorrecto. Esperado: ${item.size}; recibido: ${buffer.length}.`
          );
        }

        const hashReal = sha256Buffer(buffer);

        if (hashReal !== item.sha256) {
          throw new Error(
            'El SHA-256 del archivo almacenado no coincide.'
          );
        }

        archivosVerificados.push({
          ...item,
          path,
          buffer,
          mimeType: obtenerMimeType(
            item,
            item.name,
            buffer
          )
        });

      } catch (error) {
        errores.push({
          archivo: item.name,
          index: item.index,
          error: error.message
        });
      }
    }

    // 2. REGISTRAR METADATOS SIN DUPLICAR.

    const existentes = await obtenerAdjuntosExistentes(
      activityId
    );

    for (const archivo of archivosVerificados) {
      try {
        const existente = existentes.find(
          row => row.file_path === archivo.path
        );

        if (existente) {
          if (
            Number(existente.file_size) !== archivo.size ||
            existente.file_name !== archivo.name ||
            normalizarMime(existente.mime_type) !==
              normalizarMime(archivo.mimeType) ||
            Boolean(existente.is_inline) !==
              Boolean(archivo.isInline) ||
            normalizarContentId(existente.content_id) !==
              normalizarContentId(archivo.contentId)
          ) {
            throw new Error(
              'Ya existe un registro con la misma ruta, pero sus metadatos no coinciden.'
            );
          }

          stored++;
          continue;
        }

        const { data, error } = await db
          .from('activity_attachments')
          .insert({
            activity_id: activityId,
            file_name: archivo.name,
            file_path: archivo.path,
            file_size: archivo.size,
            mime_type: archivo.mimeType,
            is_inline: archivo.isInline,
            content_id: archivo.contentId
          })
          .select(`
            id,
            file_name,
            file_path,
            file_size,
            mime_type,
            is_inline,
            content_id
          `)
          .single();

        if (error) {
          throw new Error(
            'El archivo está en Storage, pero falló el registro de metadatos: ' +
            error.message
          );
        }

        existentes.push(data);
        stored++;

      } catch (error) {
        errores.push({
          archivo: archivo.name,
          index: archivo.index,
          error: error.message
        });
      }
    }

    // 3. RECALCULAR CANTIDAD DESDE LOS EXCEL VERIFICADOS.

    const resultadoExcel = analizarBuffersExcel(
      archivosVerificados.map(archivo => ({
        name: archivo.name,
        buffer: archivo.buffer
      }))
    );

    let quantity = activity.quantity;
    let quantitySource = activity.quantity_source;

    if (resultadoExcel.quantity !== null) {
      quantity = resultadoExcel.quantity;
      quantitySource = 'excel';

      const { error: quantityError } = await db
        .from('activities')
        .update({
          quantity,
          quantity_source: quantitySource
        })
        .eq('id', activityId);

      if (quantityError) {
        errores.push({
          archivo: '(cantidad Excel)',
          error: quantityError.message
        });
      }
    }

    // 4. HISTORIAL.

    const clasificacion = {
      activity_type: activity.activity_type,
      catalog_category: activity.catalog_category
    };

    const operationalTags = Array.isArray(
      activity.operational_tags
    ) ? activity.operational_tags : [];

    const historyRegistered = await asegurarHistorial(
      activityId,
      clasificacion,
      operationalTags,
      quantity
    );

    // 5. CONFIRMAR DATOS DEL CORREO.

    const datosCorreo = {
      bodyHtml: obtenerContenidoCorreo(payload, 'html'),
      bodyPlain: obtenerContenidoCorreo(payload, 'plain'),
      threadId: textoOpcional(
        payload.thread_id || payload.gmail_thread_id
      ),
      originalMessageId: textoOpcional(
        payload.original_message_id ||
        payload.originalMessageId
      )
    };

    const emailDataUpdated = await actualizarDatosCorreo(
      activityId,
      payload,
      datosCorreo
    );

    // 6. CONFIRMACIÓN FINAL.

    const received = manifest.length;
    const failed = errores.length;

    const complete =
      received === stored &&
      failed === 0 &&
      historyRegistered === true &&
      emailDataUpdated === true;

    console.log('====== FINALIZACIÓN CARGA DIRECTA ======');
    console.log('Actividad:', activityId);
    console.log('Mensaje:', messageId);
    console.log('Archivos recibidos:', received);
    console.log('Archivos verificados y registrados:', stored);
    console.log('Errores:', failed);
    console.log('Historial:', historyRegistered);
    console.log('Datos correo:', emailDataUpdated);
    console.log('Completo:', complete);
    console.log('========================================');

    return res.status(complete ? 200 : 500).json({
      ok: complete,
      complete,

      activity_id: activityId,

      attachments: {
        received,
        stored,
        failed,
        errors: errores
      },

      history_registered: historyRegistered,
      email_data_updated: emailDataUpdated,

      quantity,
      quantity_source: quantitySource,

      excel: {
        estructura_encontrada: resultadoExcel.estructura_encontrada,
        archivos_leidos: resultadoExcel.archivos_leidos,
        errores: resultadoExcel.errores
      },

      message: complete
        ? 'Actividad y archivos almacenados y verificados correctamente.'
        : 'La recepción todavía está incompleta. Se puede reintentar la finalización.'
    });

  } catch (error) {
    console.error('ERROR FINALIZANDO CARGA DIRECTA:', error);

    return res.status(500).json({
      ok: false,
      complete: false,
      error: 'No se pudo finalizar la recepción.',
      detail: process.env.NODE_ENV === 'development'
        ? error.message
        : undefined
    });
  }
});

// ========================================
// DIAGNÓSTICO
// ========================================

router.get('/diagnostico', (req, res) => {
  return res.status(200).json({
    ok: true,
    webhook: 'activo',

    endpoints: {
      legacy: '/capturas',
      preparar_adjuntos: '/preparar-adjuntos',
      consultar_tus_offset: '/consultar-tus-offset',
      finalizar_captura: '/finalizar-captura'
    },

    configuracion: {
      webhook_secret: Boolean(process.env.WEBHOOK_SECRET),
      supabase_url: Boolean(process.env.SUPABASE_URL),
      supabase_service_role_key: Boolean(
        process.env.SUPABASE_SERVICE_ROLE_KEY
      ),
      supabase_tus_endpoint: Boolean(
        process.env.SUPABASE_TUS_ENDPOINT
      )
    },

    limites: {
      max_json_bytes: MAX_JSON_BYTES,
      max_adjunto_legacy_bytes: MAX_ADJUNTO_BYTES,
      max_adjunto_direct_bytes: MAX_ADJUNTO_DIRECT_BYTES,
      max_adjuntos: MAX_ADJUNTOS,
      tus_chunk_bytes: MAX_TUS_CHUNK_BYTES
    },

    bucket: BUCKET_ADJUNTOS,
    almacenamiento: 'permanente_por_activity_id'
  });
});

// ========================================
// POST /capturas
// FLUJO ANTERIOR COMPATIBLE
// ========================================

router.post('/capturas', async (req, res) => {
  try {
    const payload = req.body || {};

    // 1. AUTENTICACIÓN

    if (!validarSecreto(payload.secret)) {
      return res.status(401).json({
        ok: false,
        complete: false,
        error: 'No autorizado'
      });
    }

    // 2. TAMAÑO JSON

    const tamano = validarTamanoSolicitud(payload);

    if (!tamano.valido) {
      console.error('SOLICITUD EXCEDE LÍMITE JSON:', {
        bytes: tamano.bytes,
        maximo: MAX_JSON_BYTES
      });

      return res.status(413).json({
        ok: false,
        complete: false,
        error: 'La solicitud supera el límite de 3.2 MB.',
        request_bytes: tamano.bytes,
        max_bytes: MAX_JSON_BYTES,
        retryable: false,
        action: 'Reducir el tamaño de los adjuntos antes de reenviar.'
      });
    }

    if (DIAGNOSTICO_WEBHOOK) {
      console.log('====== WEBHOOK RECIBIDO ======');
      console.log('Asunto:', payload.subject || '(Sin asunto)');
      console.log('Gmail ID:', Boolean(payload.gmail_message_id));

      console.log(
        'Thread ID:',
        Boolean(payload.thread_id || payload.gmail_thread_id)
      );

      console.log('Remitente:', extraerRemitente(payload));

      console.log(
        'Adjuntos:',
        Array.isArray(payload.attachments)
          ? payload.attachments.length
          : 0
      );

      console.log('Tamaño JSON:', tamano.bytes);
      console.log('================================');
    }

    const db = getSupabaseAdmin();

    // 3. ASUNTO

    const title =
      textoOpcional(payload.subject) || '(Sin asunto)';

    if (title.length > 500) {
      return res.status(400).json({
        ok: false,
        complete: false,
        error: 'El asunto supera los 500 caracteres.'
      });
    }

    // 4. IDENTIFICADORES

    const messageId = obtenerIdentificadorMensaje(payload);

    if (!messageId) {
      return res.status(400).json({
        ok: false,
        complete: false,
        error: 'Falta el identificador único del mensaje.'
      });
    }

    const threadId = textoOpcional(
      payload.thread_id || payload.gmail_thread_id
    );

    const originalMessageId = textoOpcional(
      payload.original_message_id || payload.originalMessageId
    );

    // 5. FECHA

    const receivedAt = obtenerFecha(payload.received_at);

    if (!receivedAt) {
      return res.status(400).json({
        ok: false,
        complete: false,
        error: 'Fecha de recepción inválida.'
      });
    }

    // 6. CUERPO

    const bodyHtml = obtenerContenidoCorreo(payload, 'html');
    const bodyPlain = obtenerContenidoCorreo(payload, 'plain');

    const datosCorreo = {
      bodyHtml,
      bodyPlain,
      threadId,
      originalMessageId
    };

    // 7. REMITENTE

    const remitente = extraerRemitente(payload);

    // 8. ADJUNTOS BASE64

    const attachments = Array.isArray(payload.attachments)
      ? payload.attachments
      : [];

    if (attachments.length > MAX_ADJUNTOS) {
      return res.status(400).json({
        ok: false,
        complete: false,
        error: 'Se supera el máximo permitido de adjuntos.'
      });
    }

    const adjuntosNormalizados = attachments.map(normalizarAdjunto);

    for (let i = 0; i < adjuntosNormalizados.length; i++) {
      const att = adjuntosNormalizados[i];

      if (!att || !att.name || !att.contentBytes) {
        return res.status(400).json({
          ok: false,
          complete: false,
          error: `El adjunto ${i + 1} tiene datos incompletos.`,
          attachment_index: i
        });
      }

      try {
        decodificarAdjunto(att.contentBytes);
      } catch (error) {
        return res.status(413).json({
          ok: false,
          complete: false,
          error: error.message,
          attachment: att.name,
          attachment_index: i
        });
      }
    }

    // 9. DUPLICADOS

    const { data: existing, error: duplicateError } = await db
      .from('activities')
      .select('id')
      .eq('source_type', 'outlook')
      .eq('source_email_id', messageId)
      .maybeSingle();

    if (duplicateError) throw duplicateError;

    if (existing) {
      console.log(
        'CORREO EXISTENTE; SE COMPLETARÁ:',
        existing.id
      );

      return await completarActividadExistente({
        res,
        activityId: existing.id,
        attachments: adjuntosNormalizados,
        payload,
        datosCorreo,
        message: 'Actividad existente verificada correctamente.'
      });
    }

    // 10. CLASIFICACIÓN

    const {
      clasificacion,
      operationalTags,
      priority
    } = construirClasificacion(
      payload,
      title,
      bodyPlain,
      bodyHtml,
      adjuntosNormalizados
    );

    // 11. EXCEL

    const resultadoExcel = contarModelosExcel(
      adjuntosNormalizados
    );

    let quantity = resultadoExcel.quantity;
    let quantitySource = resultadoExcel.quantity_source;

    if (quantity === null) {
      const cantidadPayload = obtenerCantidadPayload(payload);
      quantity = cantidadPayload.quantity;
      quantitySource = cantidadPayload.quantitySource;
    }

    // 12. ACTIVIDAD

    const activity = {
      source_type: 'outlook',
      source_email_id: messageId,

      original_message_id: originalMessageId,
      thread_id: threadId,

      title,

      requester_name: remitente.name,
      requester_email: remitente.email,

      body_html: bodyHtml,
      body_plain: bodyPlain,

      quantity,
      quantity_source: quantitySource,
      priority,

      activity_type: clasificacion.activity_type,
      catalog_category: clasificacion.catalog_category,

      classification_status: clasificacion.classification_status,
      classification_confidence: clasificacion.classification_confidence,
      matched_terms: clasificacion.matched_terms,
      operational_tags: operationalTags,

      observations:
        textoOpcional(payload.observations) ||
        textoOpcional(bodyPlain) ||
        textoOpcional(payload.body_preview) ||
        null,

      status: 'disponible',
      received_at: receivedAt
    };

    // 13. INSERTAR

    const { data: created, error: insertError } = await db
      .from('activities')
      .insert(activity)
      .select('id')
      .single();

    if (insertError) {
      if (insertError.code === '23505') {
        const { data: duplicate, error: lookupError } = await db
          .from('activities')
          .select('id')
          .eq('source_type', 'outlook')
          .eq('source_email_id', messageId)
          .maybeSingle();

        if (lookupError) throw lookupError;

        if (duplicate) {
          return await completarActividadExistente({
            res,
            activityId: duplicate.id,
            attachments: adjuntosNormalizados,
            payload,
            datosCorreo,
            message: 'Actividad existente recuperada correctamente.'
          });
        }
      }

      throw insertError;
    }

    // 14. HISTORIAL

    const historyRegistered = await asegurarHistorial(
      created.id,
      clasificacion,
      operationalTags,
      quantity
    );

    // 15. ARCHIVOS

    const resultadoAdjuntos = await procesarAdjuntos(
      created.id,
      adjuntosNormalizados
    );

    console.log('====== RECEPCIÓN ======');
    console.log('Actividad:', created.id);
    console.log('Mensaje:', messageId);
    console.log('Conversación:', threadId);
    console.log('Remitente:', remitente);
    console.log('Categoría:', clasificacion.catalog_category);
    console.log('Prioridad:', priority);
    console.log('Cantidad:', quantity);
    console.log('HTML:', Boolean(bodyHtml));
    console.log('Texto:', Boolean(bodyPlain));
    console.log('Adjuntos:', resultadoAdjuntos);
    console.log('Historial:', historyRegistered);
    console.log('=======================');

    // 16. RESPUESTA

    return responderRecepcion({
      res,
      status: 201,
      activityId: created.id,
      duplicate: false,
      attachments: resultadoAdjuntos,
      historyRegistered,
      emailDataUpdated: true,
      message: 'Actividad registrada correctamente.',

      extra: {
        activity_type: clasificacion.activity_type,
        catalog_category: clasificacion.catalog_category,
        operational_tags: operationalTags,
        priority,
        status: 'disponible',

        classification_status: clasificacion.classification_status,
        classification_confidence: clasificacion.classification_confidence,
        matched_terms: clasificacion.matched_terms,

        quantity,
        quantity_source: quantitySource,

        message_id: messageId,
        thread_id: threadId,
        original_message_id: originalMessageId,

        requester_name: remitente.name,
        requester_email: remitente.email,

        email: {
          body_html_received: Boolean(bodyHtml),
          body_plain_received: Boolean(bodyPlain)
        },

        excel: {
          estructura_encontrada: resultadoExcel.estructura_encontrada,
          archivos_leidos: resultadoExcel.archivos_leidos,
          errores: resultadoExcel.errores
        }
      }
    });

  } catch (error) {
    console.error('ERROR GENERAL WEBHOOK:', error);

    return res.status(500).json({
      ok: false,
      complete: false,
      error: 'Error interno del servidor',

      detail: process.env.NODE_ENV === 'development'
        ? error.message
        : undefined
    });
  }
});

module.exports = router;