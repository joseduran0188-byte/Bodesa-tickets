
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const XLSX = require('xlsx');
const { randomUUID, timingSafeEqual } = require('crypto');

const {
  clasificarActividad,
  detectarPrioridad
} = require('../lib/clasificador-actividades');

const router = express.Router();

const BUCKET_ADJUNTOS = 'activity-attachments';
const DIAGNOSTICO_WEBHOOK = true;

const MAX_ADJUNTOS = 100;

// Debe coincidir con Code.gs.
const MAX_ADJUNTO_BYTES = 2 * 1024 * 1024;
const MAX_JSON_BYTES = Math.floor(3.2 * 1024 * 1024);

const PRIORIDADES_VALIDAS = ['baja', 'media', 'alta', 'urgente'];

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
// UTILIDADES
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
  ) return false;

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

    // No se utiliza payload.body si es texto plano.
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

  // Compatibilidad con versiones anteriores de Code.gs,
  // donde body se enviaba directamente como texto.
  if (typeof body === 'string' && body.trim()) {
    return body;
  }

  return null;
}

// ========================================
// EXTRAER REMITENTE ORIGINAL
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
  // Se prioriza el ID individual de Gmail.
  // El InternetMessageId original se conserva aparte.
  return textoOpcional(
    payload.gmail_message_id ||
    payload.message_id ||
    payload.original_message_id ||
    payload.originalMessageId
  );
}

// ========================================
// NORMALIZAR ADJUNTOS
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

    // No se inventa CID ni inline.
    isInline: inlineDeclarado || Boolean(contentId),

    contentId
  };
}

// ========================================
// BASE64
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
      `El archivo supera el límite permitido de ${
        MAX_ADJUNTO_BYTES
      } bytes (2 MiB).`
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
  ) return 'image/jpeg';

  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([
      0x89, 0x50, 0x4E, 0x47,
      0x0D, 0x0A, 0x1A, 0x0A
    ]))
  ) return 'image/png';

  const firma = buffer.subarray(0, 6).toString('ascii');

  if (firma === 'GIF87a' || firma === 'GIF89a') {
    return 'image/gif';
  }

  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) return 'image/webp';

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
// EXCEL: CONTAR CÓDIGOS SAP
// ========================================

function normalizarEncabezado(valor = '') {
  return String(valor ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u00A0\u202F\u2007]/g, ' ')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function contarModelosExcel(attachments = []) {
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

  for (const original of attachments) {
    const att = normalizarAdjunto(original);

    if (!att?.name || !att.contentBytes) continue;

    const extension = obtenerExtension(att.name);

    if (!['xlsx', 'xlsm', 'xls'].includes(extension)) {
      continue;
    }

    try {
      const buffer = decodificarAdjunto(att.contentBytes);

      const workbook = XLSX.read(buffer, {
        type: 'buffer',
        cellDates: false
      });

      const diagnosticoArchivo = {
        archivo: att.name,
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
          ) continue;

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

      archivosLeidos.push(att.name);
      diagnostico.push(diagnosticoArchivo);

    } catch (error) {
      errores.push({
        archivo: att.name,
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

// ========================================
// STORAGE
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

async function objetoStorageCoincide(filePath, bufferEsperado) {
  if (!filePath) return false;

  const { data, error } = await getSupabaseAdmin()
    .storage
    .from(BUCKET_ADJUNTOS)
    .download(filePath);

  if (error || !data) return false;

  const buffer = Buffer.from(await data.arrayBuffer());

  return buffer.equals(bufferEsperado);
}

// ========================================
// GUARDAR ADJUNTOS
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
    let storagePath = null;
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

      // Comprobación de idempotencia:
      // si el mismo archivo ya existe y su contenido coincide,
      // se considera guardado sin volver a subirlo.
      for (let i = 0; i < existentes.length; i++) {
        if (utilizados.has(i)) continue;

        const existente = existentes[i];

        if (
          existente.file_name !== nombre ||
          Number(existente.file_size) !== buffer.length ||
          Boolean(existente.is_inline) !== att.isInline ||
          normalizarContentId(existente.content_id) !== att.contentId
        ) continue;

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

      storagePath =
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
          'Error guardando metadatos: ' + insertError.message
        );
      }

      existentes.push(metadata);
      utilizados.add(existentes.length - 1);
      resultados.exitosos++;
      storagePath = null;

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

      if (storagePath) {
        const { error: removeError } = await db.storage
          .from(BUCKET_ADJUNTOS)
          .remove([storagePath]);

        if (removeError) {
          console.error(
            'ERROR LIMPIANDO ARCHIVO INCOMPLETO:',
            removeError.message
          );
        }
      }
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
// ACTUALIZAR DATOS DEL CORREO EXISTENTE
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

  if (Object.keys(actualizacion).length === 0) return true;

  const { data, error } = await db
    .from('activities')
    .update(actualizacion)
    .eq('id', activityId)
    .select('id')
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

  return true;
}

// ========================================
// RESPUESTA UNIFICADA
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
// COMPLETAR ACTIVIDAD EXISTENTE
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

  // Se intentan reparar adjuntos e historial aunque
  // la actualización del cuerpo del correo falle.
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
    console.error(
      'ERROR RECUPERANDO ACTIVIDAD:',
      error
    );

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
// DIAGNÓSTICO
// ========================================

router.get('/diagnostico', (req, res) => {
  return res.status(200).json({
    ok: true,
    webhook: 'activo',

    configuracion: {
      webhook_secret: Boolean(process.env.WEBHOOK_SECRET),
      supabase_url: Boolean(process.env.SUPABASE_URL),
      supabase_service_role_key: Boolean(
        process.env.SUPABASE_SERVICE_ROLE_KEY
      )
    },

    limites: {
      max_json_bytes: MAX_JSON_BYTES,
      max_adjunto_bytes: MAX_ADJUNTO_BYTES,
      max_adjuntos: MAX_ADJUNTOS
    },

    bucket: BUCKET_ADJUNTOS
  });
});

// ========================================
// POST /api/webhook/capturas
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

    // 2. VALIDAR TAMAÑO TOTAL DEL JSON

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
    // Un mensaje sin asunto sí puede generar actividad.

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

    // 6. CUERPO DEL CORREO

    const bodyHtml = obtenerContenidoCorreo(payload, 'html');
    const bodyPlain = obtenerContenidoCorreo(payload, 'plain');

    const datosCorreo = {
      bodyHtml,
      bodyPlain,
      threadId,
      originalMessageId
    };

    // 7. REMITENTE ORIGINAL

    const remitente = extraerRemitente(payload);

    // 8. ADJUNTOS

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

      // Validación anticipada de Base64 y tamaño.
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

    // 9. BUSCAR ACTIVIDAD EXISTENTE POR ID DE GMAIL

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

    const bodyClasificacion =
      bodyPlain ||
      payload.body_preview ||
      payload.observations ||
      bodyHtml ||
      '';

    const datosClasificacion = {
      subject: title,
      body: bodyClasificacion,
      attachments: adjuntosNormalizados
    };

    const clasificacion = clasificarActividad(
      datosClasificacion
    );

    const operationalTags = Array.isArray(
      clasificacion.operational_tags
    ) ? clasificacion.operational_tags : [];

    // 11. PRIORIDAD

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

    // 12. EXCEL

    const resultadoExcel = contarModelosExcel(
      adjuntosNormalizados
    );

    let quantity = resultadoExcel.quantity;
    let quantitySource = resultadoExcel.quantity_source;

    if (
      quantity === null &&
      payload.quantity !== undefined &&
      payload.quantity !== null &&
      String(payload.quantity).trim() !== ''
    ) {
      const cantidad = Number(payload.quantity);

      if (Number.isInteger(cantidad) && cantidad >= 0) {
        quantity = cantidad;
        quantitySource = 'payload';
      }
    }

    // 13. CONSTRUIR ACTIVIDAD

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

    // 14. INSERTAR ACTIVIDAD

    const { data: created, error: insertError } = await db
      .from('activities')
      .insert(activity)
      .select('id')
      .single();

    if (insertError) {
      // Recuperación si otra petición insertó el mismo mensaje
      // entre la consulta de duplicados y este INSERT.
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

    // 15. HISTORIAL

    const historyRegistered = await asegurarHistorial(
      created.id,
      clasificacion,
      operationalTags,
      quantity
    );

    // 16. ARCHIVOS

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

    // 17. RESPUESTA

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
