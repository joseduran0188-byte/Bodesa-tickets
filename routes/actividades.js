const express = require('express');
const { createClient } = require('@supabase/supabase-js');

const {
  requireAuth,
  requireStaff,
  requireAdmin
} = require('../middleware/auth');

const router = express.Router({ mergeParams: true });

router.use(requireAuth, requireStaff);

// ========================================
// CLIENTE ADMINISTRATIVO DE SUPABASE
// ========================================

let supabaseAdmin = null;

function getSupabaseAdmin() {
  if (supabaseAdmin) return supabaseAdmin;

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error(
      'Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY'
    );
  }

  supabaseAdmin = createClient(
    supabaseUrl,
    serviceRoleKey,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false
      }
    }
  );

  return supabaseAdmin;
}

// ========================================
// CONFIGURACIÓN GENERAL
// ========================================

const ZONA_HORARIA = 'America/Mexico_City';

// Las URLs firmadas duran una hora.
// Se genera una URL nueva en cada solicitud.
const VIGENCIA_URL_ADJUNTOS = 3600;

function baseUrl(req) {
  return `/sesion/${encodeURIComponent(req.params.sessionToken)}/actividades`;
}

// ========================================
// ENCABEZADOS PARA EVITAR CACHÉ DE ARCHIVOS
// ========================================

function configurarRespuestaArchivo(res) {
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Expires': '0',
    'Surrogate-Control': 'no-store'
  });
}

 // ========================================
 // UTILIDADES PARA MOSTRAR EL CORREO ORIGINAL
 // ========================================

function normalizarContentId(value) {
  return String(value || '')
    .trim()
    .replace(/^cid:/i, '')
    .replace(/^<|>$/g, '')
    .trim()
    .toLowerCase();
}

function escaparHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
// ========================================
// LIMPIAR ENVOLTURA TÉCNICA DE BODESA
// Conserva el cuerpo original del correo.
// ========================================

function limpiarEnvolturaBodesa(contenido) {
  let resultado = String(contenido || '');

  // Eliminar los datos técnicos del remitente.
  resultado = resultado.replace(
    /---\s*DATOS\s+ORIGINALES\s+BODESA\s*---[\s\S]*?---\s*FIN\s+DATOS\s+ORIGINALES\s*---/gi,
    ''
  );

  // Eliminar únicamente los delimitadores del cuerpo HTML.
  // El contenido que se encuentra entre ellos se conserva.
  resultado = resultado.replace(
    /---\s*CUERPO\s+HTML\s+ORIGINAL\s*---/gi,
    ''
  );

  resultado = resultado.replace(
    /---\s*FIN\s+CUERPO\s+HTML\s+ORIGINAL\s*---/gi,
    ''
  );

  return resultado.trim();
}

function extraerContenidoHtml(html) {
  // Primero retirar la envoltura técnica de Bodesa.
  let documento = limpiarEnvolturaBodesa(html);

  // Recuperar los estilos que puedan encontrarse en el HEAD.
  const estilos = [
    ...documento.matchAll(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi)
  ].map(match => match[0]).join('\n');

  // Si existe BODY, utilizar su contenido.
  const coincidenciaBody = documento.match(
    /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i
  );

  let contenido = coincidenciaBody
    ? coincidenciaBody[1]
    : documento;

  // Volver a limpiar por si los delimitadores estaban dentro del BODY.
  contenido = limpiarEnvolturaBodesa(contenido);

  // Retirar contenido activo y elementos que no necesitamos.
  contenido = contenido
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object\s*>/gi, '')
    .replace(/<embed\b[^>]*\/?>/gi, '')
    .replace(/<form\b[^>]*>[\s\S]*?<\/form\s*>/gi, '')
    .replace(/<base\b[^>]*\/?>/gi, '')
    .replace(/<meta\b[^>]*\/?>/gi, '')
    .replace(/<link\b[^>]*\/?>/gi, '');

  // Eliminar manejadores de eventos.
  contenido = contenido.replace(
    /\s+on[a-z0-9_-]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi,
    ''
  );

  // Evitar protocolos ejecutables.
  contenido = contenido.replace(
    /\s+(href|src|xlink:href)\s*=\s*(["'])\s*javascript:[\s\S]*?\2/gi,
    ''
  );

  return estilos + '\n' + contenido;
}

// ========================================
// FECHA ACTUAL EN MÉXICO
// ========================================

function obtenerFechaMexico() {
  const partes = new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA_HORARIA,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());

  const valores = {};

  for (const parte of partes) {
    if (parte.type !== 'literal') {
      valores[parte.type] = parte.value;
    }
  }

  return `${valores.year}-${valores.month}-${valores.day}`;
}

// ========================================
// RANGO DE HOY EN HORARIO DE MÉXICO
//
// Ciudad de México utiliza UTC-6 actualmente.
// El rango se construye desde las 00:00 locales.
// ========================================

function obtenerRangoHoyMexico() {
  const fechaMexico = obtenerFechaMexico();

  const inicio = new Date(
    `${fechaMexico}T06:00:00.000Z`
  );

  const fin = new Date(
    inicio.getTime() + 24 * 60 * 60 * 1000
  );

  return {
    fechaMexico,
    inicio: inicio.toISOString(),
    fin: fin.toISOString()
  };
}

// ========================================
// CONSTRUIR URL CONSERVANDO FILTROS
// ========================================

function construirUrlPeriodo(req, periodo, page = 1) {
  const params = new URLSearchParams();

  const category = String(req.query.category || '').trim();
  const tag = String(req.query.tag || '').trim();

  if (category) params.set('category', category);
  if (tag) params.set('tag', tag);

  if (periodo && periodo !== 'todas') {
    params.set('periodo', periodo);
  }

  if (page > 1) {
    params.set('page', String(page));
  }

  const query = params.toString();

  return query
    ? `${baseUrl(req)}?${query}`
    : baseUrl(req);
}

function paginationUrl(req, page) {
  const periodo = String(req.query.periodo || 'todas');

  return construirUrlPeriodo(
    req,
    periodo,
    page
  );
}

function renderData(req, extra = {}) {
  return {
    user: req.user,
    sessionToken: req.params.sessionToken,
    dashboardUrl: baseUrl(req),

    logoutUrl:
      `/sesion/${encodeURIComponent(req.params.sessionToken)}/logout`,

    paginationUrl: (page) => paginationUrl(req, page),

    categoriaLabel: (key) => {
      const categoriaPrincipal = obtenerCategoriaPrincipal(key);

      const categoria = CATEGORIAS_RESUMEN.find(
        item => item.key === categoriaPrincipal
      );

      return categoria?.label || 'Por clasificar';
    },

    formatDate: (date) => {
      if (!date) return '—';

      return new Date(date).toLocaleString('es-MX', {
        timeZone: ZONA_HORARIA,
        dateStyle: 'medium',
        timeStyle: 'short'
      });
    },

    ...extra
  };
}

function textoOpcional(value) {
  const texto = String(value ?? '').trim();
  return texto || null;
}

const PRIORIDADES_VALIDAS = [
  'baja',
  'media',
  'alta',
  'urgente'
];

const ORDEN_PRIORIDADES = {
  urgente: 4,
  alta: 3,
  media: 2,
  baja: 1
};

const ESTADOS_TABLERO = [
  'disponible',
  'en_proceso',
  'pendiente_validacion',
  'devuelta',
  'validada'
];

const ESTADOS_OPERATIVOS = [
  'disponible',
  'en_proceso',
  'pendiente_validacion',
  'devuelta'
];

// ========================================
// CATÁLOGO PRINCIPAL DE CATEGORÍAS
// ========================================

const CATEGORIAS_RESUMEN = [
  { key: 'precios_costos', label: 'Precios y costos' },
  { key: 'codigos_catalogo', label: 'Códigos y catálogo' },
  { key: 'claves_marcas', label: 'Claves y marcas' },
  { key: 'tallas_surtido', label: 'Tallas y surtido' },
  { key: 'descuentos_promociones', label: 'Descuentos y promociones' },
  { key: 'movimientos_especiales', label: 'Movimientos especiales' },
  { key: 'patrones_dc', label: 'Patrones DC' },
  { key: 'por_clasificar', label: 'Por clasificar' }
];

// ========================================
// EQUIVALENCIAS DE CATEGORÍAS HISTÓRICAS
// No modifica catalog_category en Supabase.
// ========================================

const EQUIVALENCIAS_CATEGORIAS = {
  precios_costos: [
    'precios_costos'
  ],

  codigos_catalogo: [
    'codigos_catalogo',
    'ean_upc'
  ],

  claves_marcas: [
    'claves_marcas',
    'clases_reclasificacion',
    'marcas_descripciones'
  ],

  tallas_surtido: [
    'tallas_surtido'
  ],

  descuentos_promociones: [
    'descuentos_promociones'
  ],

  movimientos_especiales: [
    'movimientos_especiales'
  ],

  patrones_dc: [
    'patrones_dc'
  ],

  por_clasificar: [
    'por_clasificar',
    'proveedores',
    'temporadas_modelos',
    'condiciones_comerciales'
  ]
};

// ========================================
// CATEGORÍAS HISTÓRICAS RECONOCIDAS
// ========================================

const TODAS_LAS_CATEGORIAS_RECONOCIDAS = [
  ...new Set(
    Object.values(EQUIVALENCIAS_CATEGORIAS).flat()
  )
];

const CATEGORIAS_CLASIFICADAS = [
  ...new Set(
    Object.entries(EQUIVALENCIAS_CATEGORIAS)
      .filter(([categoriaPrincipal]) => {
        return categoriaPrincipal !== 'por_clasificar';
      })
      .flatMap(([, equivalencias]) => equivalencias)
  )
];

// ========================================
// OBTENER CATEGORÍA PRINCIPAL
// ========================================

function obtenerCategoriaPrincipal(categoriaOriginal) {
  const categoria = String(
    categoriaOriginal || 'por_clasificar'
  ).trim().toLowerCase();

  for (const [principal, equivalencias] of Object.entries(
    EQUIVALENCIAS_CATEGORIAS
  )) {
    if (equivalencias.includes(categoria)) {
      return principal;
    }
  }

  return 'por_clasificar';
}

// ========================================
// OBTENER EQUIVALENCIAS DE UNA CATEGORÍA
// ========================================

function obtenerEquivalenciasCategoria(categoriaPrincipal) {
  return EQUIVALENCIAS_CATEGORIAS[categoriaPrincipal] || [];
}

// ========================================
// CATÁLOGO DE ETIQUETAS OPERATIVAS
// ========================================

const ETIQUETAS_RESUMEN = [
  { key: 'OL04', label: 'OL04' },
  { key: 'DDD', label: 'DDD' },
  { key: 'PVC', label: 'PVC' }
];

// ========================================
// ESTADOS
// ========================================

const ESTADOS_RESUMEN = [
  { key: 'disponible', label: 'Disponibles' },
  { key: 'en_proceso', label: 'En proceso' },
  { key: 'pendiente_validacion', label: 'Pendientes de validación' },
  { key: 'devuelta', label: 'Devueltas' },
  { key: 'validada', label: 'Validadas' },
  { key: 'cancelada', label: 'Canceladas' }
];

// ========================================
// CREAR RESUMEN VACÍO
// ========================================

function crearResumenVacio() {
  return {
    totalActividades: 0,
    totalModelos: 0,

    categorias: CATEGORIAS_RESUMEN.map(categoria => ({
      ...categoria,
      actividades: 0,
      modelos: 0
    })),

    estados: ESTADOS_RESUMEN.map(estado => ({
      ...estado,
      total: 0
    })),

    etiquetas: ETIQUETAS_RESUMEN.map(etiqueta => ({
      ...etiqueta,
      actividades: 0
    }))
  };
}

// ========================================
// OBTENER RESUMEN COMPLETO
// ========================================

async function obtenerResumenActividades(supabase) {
  const resumen = crearResumenVacio();

  const categoriasPorClave = new Map(
    resumen.categorias.map(item => [
      item.key,
      item
    ])
  );

  const estadosPorClave = new Map(
    resumen.estados.map(item => [
      item.key,
      item
    ])
  );

  const etiquetasPorClave = new Map(
    resumen.etiquetas.map(item => [
      item.key,
      item
    ])
  );

  const TAMANO_BLOQUE = 1000;

  const {
    data: primerBloque,
    count,
    error
  } = await supabase
    .from('activities')
    .select(
      'id, status, catalog_category, quantity, operational_tags',
      { count: 'exact' }
    )
    .order('id', {
      ascending: true
    })
    .range(0, TAMANO_BLOQUE - 1);

  if (error) throw error;

  const totalRegistros = count || 0;

  function procesarBloque(registros) {
    for (const actividad of registros || []) {
      const estado = String(
        actividad.status || ''
      ).trim().toLowerCase();

      const categoriaOriginal = String(
        actividad.catalog_category || 'por_clasificar'
      ).trim().toLowerCase();

      const categoriaPrincipal =
        obtenerCategoriaPrincipal(categoriaOriginal);

      const cantidad = Number(actividad.quantity) || 0;

      resumen.totalActividades += 1;
      resumen.totalModelos += cantidad;

      const categoriaResumen =
        categoriasPorClave.get(categoriaPrincipal);

      if (categoriaResumen) {
        categoriaResumen.actividades += 1;
        categoriaResumen.modelos += cantidad;
      }

      const estadoResumen = estadosPorClave.get(estado);

      if (estadoResumen) {
        estadoResumen.total += 1;
      }

      const etiquetas = Array.isArray(
        actividad.operational_tags
      )
        ? actividad.operational_tags
        : [];

      const etiquetasUnicas = new Set(
        etiquetas.map(etiqueta =>
          String(etiqueta).trim().toUpperCase()
        )
      );

      for (const etiqueta of etiquetasUnicas) {
        const etiquetaResumen =
          etiquetasPorClave.get(etiqueta);

        if (etiquetaResumen) {
          etiquetaResumen.actividades += 1;
        }
      }
    }
  }

  procesarBloque(primerBloque);

  for (
    let desde = TAMANO_BLOQUE;
    desde < totalRegistros;
    desde += TAMANO_BLOQUE
  ) {
    const hasta = Math.min(
      desde + TAMANO_BLOQUE - 1,
      totalRegistros - 1
    );

    const {
      data,
      error: errorBloque
    } = await supabase
      .from('activities')
      .select(
        'id, status, catalog_category, quantity, operational_tags'
      )
      .order('id', {
        ascending: true
      })
      .range(desde, hasta);

    if (errorBloque) throw errorBloque;

    procesarBloque(data);
  }

  if (resumen.totalActividades !== totalRegistros) {
    console.warn(
      'ADVERTENCIA: el total leído no coincide con Supabase.',
      {
        totalSupabase: totalRegistros,
        totalLeido: resumen.totalActividades
      }
    );
  }

  return resumen;
}

// ========================================
// VALIDAR FILTROS DEL DASHBOARD
// ========================================

function obtenerFiltros(req) {
  const categoriaSolicitada = String(
    req.query.category || ''
  ).trim();

  const etiquetaSolicitada = String(
    req.query.tag || ''
  ).trim().toUpperCase();

  const periodoSolicitado = String(
    req.query.periodo || 'todas'
  ).trim().toLowerCase();

  const categoriaValida = CATEGORIAS_RESUMEN.some(
    item => item.key === categoriaSolicitada
  );

  const etiquetaValida = ETIQUETAS_RESUMEN.some(
    item => item.key === etiquetaSolicitada
  );

  const periodoValido = [
    'hoy',
    'todas'
  ].includes(periodoSolicitado);

  return {
    categoriaFiltro: categoriaValida
      ? categoriaSolicitada
      : '',

    etiquetaFiltro: etiquetaValida
      ? etiquetaSolicitada
      : '',

    periodoFiltro: periodoValido
      ? periodoSolicitado
      : 'todas'
  };
}

// ========================================
// APLICAR FILTRO DE CATEGORÍA
// ========================================

function aplicarFiltroCategoria(consulta, categoriaFiltro) {
  if (!categoriaFiltro) return consulta;

  if (categoriaFiltro === 'por_clasificar') {
    const listaExcluidas = CATEGORIAS_CLASIFICADAS.join(',');

    return consulta.or(
      `catalog_category.is.null,catalog_category.not.in.(${listaExcluidas})`
    );
  }

  const equivalencias = obtenerEquivalenciasCategoria(
    categoriaFiltro
  );

  if (!equivalencias.length) return consulta;

  return consulta.in(
    'catalog_category',
    equivalencias
  );
}

// ========================================
// DASHBOARD DE ACTIVIDADES
// PAGINACIÓN: 10 REGISTROS POR PÁGINA
// ========================================

// ========================================
// PANEL OPERATIVO: SOLO ACTIVIDADES SIN FINALIZAR
// El histórico se consulta en /historial.
// ========================================

router.get('/', async (req, res) => {
  try {
    const REGISTROS_POR_PAGINA = 15;
    const scopeSolicitado = String(req.query.scope || '').trim().toLowerCase();
    const scopesValidos = ['total', 'assigned', 'free'];
    const scope = scopesValidos.includes(scopeSolicitado) ? scopeSolicitado : '';
    const categoriaSolicitada = String(req.query.category || '').trim();
    const categoriaValida = CATEGORIAS_RESUMEN.some(c => c.key === categoriaSolicitada);
    const categoriaSeleccionada = categoriaValida ? categoriaSolicitada : '';
    const pageParam = String(req.query.page || '1');
    const paginaSolicitada = /^\d+$/.test(pageParam) ? Number(pageParam) : 1;
    const paginaInicial = Math.max(1, paginaSolicitada);
    const desde = (paginaInicial - 1) * REGISTROS_POR_PAGINA;
    const hasta = desde + REGISTROS_POR_PAGINA - 1;

    const contar = (configurar) => {
      let q = req.supabase.from('activities').select('id', { count: 'exact', head: true });
      q = configurar(q.in('status', ESTADOS_OPERATIVOS));
      return q;
    };
    const totalQuery = contar(q => q);
    const asignadasQuery = contar(q => q.not('current_responsible_id', 'is', null));
    const libresQuery = contar(q => q.is('current_responsible_id', null));
    const [totalResp, asignadasResp, libresResp] = await Promise.all([totalQuery, asignadasQuery, libresQuery]);
    for (const r of [totalResp, asignadasResp, libresResp]) if (r.error) throw r.error;

    const resumenOperativo = {
      totalSinFinalizar: totalResp.count || 0,
      pendientesAsignados: asignadasResp.count || 0,
      pendientesLibres: libresResp.count || 0
    };

    // La primera pantalla solo ejecuta conteos ligeros. El desglose por categoría
    // se calcula únicamente después de seleccionar uno de los tres indicadores.
    let categoriasDesglose = [];
    let activities = [];
    let totalActividades = 0;
    let totalPaginas = 1;
    let paginaActual = 1;
    let paginas = [];
    let rangoHoy = null;

    if (scope) {
      const configurarScope = q => {
        q = q.in('status', ESTADOS_OPERATIVOS);
        if (scope === 'assigned') q = q.not('current_responsible_id', 'is', null);
        if (scope === 'free') q = q.is('current_responsible_id', null);
        return q;
      };

      if (!categoriaSeleccionada) {
        const acumulado = new Map(CATEGORIAS_RESUMEN.map(c => [c.key, { ...c, total: 0 }]));
        const TAMANO_BLOQUE = 1000;
        let desdeBloque = 0;
        while (true) {
          const { data, error } = await configurarScope(
            req.supabase.from('activities').select('id,catalog_category,current_responsible_id')
          ).order('id', { ascending: true }).range(desdeBloque, desdeBloque + TAMANO_BLOQUE - 1);
          if (error) throw error;
          const bloque = data || [];
          for (const act of bloque) {
            const key = obtenerCategoriaPrincipal(act.catalog_category);
            const item = acumulado.get(key);
            if (item) item.total += 1;
          }
          if (bloque.length < TAMANO_BLOQUE) break;
          desdeBloque += TAMANO_BLOQUE;
        }
        categoriasDesglose = [...acumulado.values()].filter(c => c.total > 0);
      } else {
        let consulta = req.supabase
          .from('activities')
          .select('*, current_responsible:profiles!activities_current_responsible_id_fkey(full_name,email)', { count: 'exact' });
        consulta = configurarScope(consulta);
        consulta = aplicarFiltroCategoria(consulta, categoriaSeleccionada);
        const { data, count, error } = await consulta
          .order('received_at', { ascending: true, nullsFirst: true })
          .order('created_at', { ascending: true })
          .range(desde, hasta);
        if (error) throw error;
        activities = data || [];
        totalActividades = count || 0;
        totalPaginas = Math.max(1, Math.ceil(totalActividades / REGISTROS_POR_PAGINA));
        if (paginaInicial > totalPaginas && totalActividades > 0) {
          const params = new URLSearchParams({ scope, category: categoriaSeleccionada, page: String(totalPaginas) });
          return res.redirect(302, `${baseUrl(req)}?${params.toString()}`);
        }
        paginaActual = Math.min(paginaInicial, totalPaginas);
        const inicioVentana = Math.max(1, Math.min(paginaActual - 2, totalPaginas - 4));
        paginas = Array.from({ length: Math.min(5, totalPaginas) }, (_, i) => inicioVentana + i);
      }
    }

    const urlScope = value => `${baseUrl(req)}?scope=${encodeURIComponent(value)}`;
    const urlCategoria = key => `${baseUrl(req)}?scope=${encodeURIComponent(scope)}&category=${encodeURIComponent(key)}`;
    const paginationUrl = page => `${urlCategoria(categoriaSeleccionada)}&page=${page}`;

    return res.render('actividades/dashboard', renderData(req, {
      title: 'Panel operativo | Capturas',
      resumenOperativo,
      scope,
      categoriaSeleccionada,
      categoriasDesglose,
      activities,
      totalActividades,
      totalPaginas,
      paginaActual,
      paginas,
      tienePaginaAnterior: paginaActual > 1,
      tienePaginaSiguiente: paginaActual < totalPaginas,
      paginaAnterior: paginaActual - 1,
      paginaSiguiente: paginaActual + 1,
      desdeRegistro: totalActividades ? desde + 1 : 0,
      hastaRegistro: Math.min(desde + activities.length, totalActividades),
      scopeLabel: scope === 'assigned' ? 'Pendientes asignados' : scope === 'free' ? 'Pendientes por asignar' : 'Total sin finalizar',
      urlScope,
      urlCategoria,
      paginationUrl,
      categoriasFiltro: CATEGORIAS_RESUMEN
    }));
  } catch (err) {
    console.error('ERROR PANEL OPERATIVO:', err);
    return res.status(500).send('No se pudo cargar el panel operativo');
  }
});

router.get('/historial', async (req, res) => {
  try {
    const REGISTROS_POR_PAGINA = 10;

    const {
      categoriaFiltro,
      etiquetaFiltro,
      periodoFiltro
    } = obtenerFiltros(req);

    const pageParam = String(req.query.page || '1');

    const paginaSolicitada = /^\d+$/.test(pageParam)
      ? Number(pageParam)
      : 1;

    const paginaInicial = Math.max(1, paginaSolicitada);

    const desde = (paginaInicial - 1) * REGISTROS_POR_PAGINA;
    const hasta = desde + REGISTROS_POR_PAGINA - 1;

    let consulta = req.supabase
      .from('activities')
      .select(`
        *,
        current_responsible:profiles!activities_current_responsible_id_fkey(
          full_name,
          email
        )
      `, {
        count: 'exact'
      });

    consulta = aplicarFiltroCategoria(
      consulta,
      categoriaFiltro
    );

    if (etiquetaFiltro) {
      consulta = consulta.filter(
        'operational_tags',
        'cs',
        JSON.stringify([etiquetaFiltro])
      );
    }

    let rangoHoy = null;

    if (periodoFiltro === 'hoy') {
      rangoHoy = obtenerRangoHoyMexico();

      consulta = consulta
        .gte('received_at', rangoHoy.inicio)
        .lt('received_at', rangoHoy.fin);
    }

    const {
      data: activities,
      count,
      error
    } = await consulta
      .order('received_at', {
        ascending: false,
        nullsFirst: false
      })
      .order('created_at', {
        ascending: false
      })
      .range(desde, hasta);

    if (error) {
      console.error('ERROR DASHBOARD ACTIVIDADES:', error);

      return res.status(500).send(
        'Error al cargar actividades'
      );
    }

    const totalActividades = count || 0;

    const totalPaginas = Math.max(
      1,
      Math.ceil(totalActividades / REGISTROS_POR_PAGINA)
    );

    if (
      paginaInicial > totalPaginas &&
      totalActividades > 0
    ) {
      const params = new URLSearchParams(req.query);
      params.set('page', String(totalPaginas));
      return res.redirect(302, `${baseUrl(req)}/historial?${params.toString()}`);
    }

    const paginaActual = Math.min(
      paginaInicial,
      totalPaginas
    );

    const inicioVentana = Math.max(
      1,
      Math.min(paginaActual - 2, totalPaginas - 4)
    );

    const paginas = Array.from(
      {
        length: Math.min(5, totalPaginas)
      },
      (_, i) => inicioVentana + i
    );

    const registrosActuales = activities || [];

    const desdeRegistro = totalActividades === 0
      ? 0
      : desde + 1;

    const hastaRegistro = Math.min(
      desde + registrosActuales.length,
      totalActividades
    );

    let resumenActividades = crearResumenVacio();

    try {
      resumenActividades = await obtenerResumenActividades(
        req.supabase
      );

      console.log('========== RESUMEN ACTIVIDADES ==========');
      console.log('Total actividades:', resumenActividades.totalActividades);
      console.log('Total modelos:', resumenActividades.totalModelos);

      console.log(
        'Resumen por categoría consolidada:',
        resumenActividades.categorias.map(item => ({
          categoria: item.key,
          actividades: item.actividades,
          modelos: item.modelos
        }))
      );

      console.log('Resumen por etiqueta:', resumenActividades.etiquetas);
      console.log('Resumen por estado:', resumenActividades.estados);
      console.log('=========================================');

    } catch (errorResumen) {
      console.error(
        'ERROR AL CALCULAR RESUMEN DE ACTIVIDADES:',
        errorResumen
      );
    }

    console.log('========== PAGINACIÓN ACTIVIDADES ==========');
    console.log('Página actual:', paginaActual);
    console.log('Total actividades:', totalActividades);
    console.log('Total páginas:', totalPaginas);
    console.log('Registros obtenidos:', registrosActuales.length);
    console.log('Rango:', desdeRegistro, '-', hastaRegistro);
    console.log('Filtro categoría:', categoriaFiltro || 'Todas');
    console.log('Filtro etiqueta:', etiquetaFiltro || 'Todas');
    console.log('Filtro periodo:', periodoFiltro);

    if (rangoHoy) {
      console.log('Fecha México:', rangoHoy.fechaMexico);
      console.log('Inicio UTC:', rangoHoy.inicio);
      console.log('Fin UTC:', rangoHoy.fin);
    }

    console.log('============================================');

    return res.render(
      'actividades/historial',
      renderData(req, {
        title: 'Historial de actividades',
        activities: registrosActuales,
        resumenActividades,
        paginaActual,
        totalPaginas,
        totalActividades,
        registrosPorPagina: REGISTROS_POR_PAGINA,
        desdeRegistro,
        hastaRegistro,
        paginas,
        tienePaginaAnterior: paginaActual > 1,
        tienePaginaSiguiente: paginaActual < totalPaginas,
        paginaAnterior: paginaActual - 1,
        paginaSiguiente: paginaActual + 1,
        categoriaFiltro,
        etiquetaFiltro,
        periodoFiltro,
        fechaFiltroHoy: rangoHoy?.fechaMexico || null,
        urlHoy: construirUrlPeriodo(req, 'hoy').replace(baseUrl(req), `${baseUrl(req)}/historial`),
        urlTodas: construirUrlPeriodo(req, 'todas').replace(baseUrl(req), `${baseUrl(req)}/historial`),
        paginationUrl: (page) => {
          const params = new URLSearchParams(req.query);
          params.set('page', String(page));
          return `${baseUrl(req)}/historial?${params.toString()}`;
        },
        categoriasFiltro: CATEGORIAS_RESUMEN,
        etiquetasFiltro: ETIQUETAS_RESUMEN
      })
    );

  } catch (err) {
    console.error('ERROR DASHBOARD:', err);

    return res.status(500).send('Error interno');
  }
});

// ========================================
// MÉTRICAS DE PRODUCTIVIDAD
// ========================================

// ========================================
// MÉTRICAS BASADAS EN EVENTOS AUDITABLES
// No utiliza metricas_productividad porque su atribución histórica
// puede asignar validaciones al usuario equivocado.
// ========================================

async function consultarTodosLosRegistros(query, etiqueta) {
  const TAMANO = 1000;
  const resultados = [];
  let desde = 0;

  while (true) {
    const { data, error } = await query.range(desde, desde + TAMANO - 1);
    if (error) {
      console.error(`ERROR CONSULTANDO ${etiqueta}:`, error);
      throw error;
    }
    const bloque = data || [];
    resultados.push(...bloque);
    if (bloque.length < TAMANO) break;
    desde += TAMANO;
  }
  return resultados;
}

function fechaISODesdeDias(dias) {
  const fecha = new Date();
  fecha.setDate(fecha.getDate() - dias);
  return fecha.toISOString();
}

async function construirMetricasEventos(supabase, dias) {
  const desde = fechaISODesdeDias(dias);
  const hasta = new Date().toISOString();

  const [historial, asignaciones] = await Promise.all([
    consultarTodosLosRegistros(
      supabase.from('activity_history')
        .select('id, activity_id, actor_id, action, created_at, metadata')
        .gte('created_at', desde)
        .lte('created_at', hasta)
        .order('created_at', { ascending: true }),
      'HISTORIAL DE ACTIVIDADES'
    ),
    consultarTodosLosRegistros(
      supabase.from('activity_assignments')
        .select('id, activity_id, collaborator_id, responsible_name, taken_at, released_at, release_reason')
        .lte('taken_at', hasta)
        .or(`released_at.is.null,released_at.gte.${desde}`)
        .order('taken_at', { ascending: true }),
      'ASIGNACIONES DE ACTIVIDADES'
    )
  ]);

  const asignacionesPorActividad = new Map();
  for (const asignacion of asignaciones) {
    if (!asignacionesPorActividad.has(asignacion.activity_id)) {
      asignacionesPorActividad.set(asignacion.activity_id, []);
    }
    asignacionesPorActividad.get(asignacion.activity_id).push(asignacion);
  }

  const colaboradores = new Map();
  const ambiguas = { terminadas: 0, validadas: 0, liberadas: 0 };
  const tendenciaPorFecha = new Map();
  const claveFechaMexico = (valor) => new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City',
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(valor));
  const registrarTendencia = (evento, campo) => {
    const fecha = claveFechaMexico(evento.created_at);
    if (!tendenciaPorFecha.has(fecha)) {
      tendenciaPorFecha.set(fecha, {
        fecha, tomadas: 0, terminadas: 0, validadas: 0, liberadas: 0
      });
    }
    tendenciaPorFecha.get(fecha)[campo] += 1;
  };
  const obtenerColaborador = (id, nombreFallback) => {
    const clave = id || `sin-id:${nombreFallback || 'desconocido'}`;
    if (!colaboradores.has(clave)) {
      colaboradores.set(clave, {
        collaborator_id: id || null,
        full_name: nombreFallback || 'Sin atribución',
        email: '', tomadas: 0, terminadas: 0, validadas: 0, liberadas: 0
      });
    }
    return colaboradores.get(clave);
  };

  const asignacionActivaEn = (actividadId, instante) => {
    const t = new Date(instante).getTime();
    return (asignacionesPorActividad.get(actividadId) || []).filter(a => {
      const inicio = new Date(a.taken_at).getTime();
      const fin = a.released_at ? new Date(a.released_at).getTime() : Infinity;
      return Number.isFinite(t) && inicio <= t && fin >= t;
    });
  };

  const accionesTomar = new Set(['tomar', 'tomar_actividad']);
  for (const evento of historial) {
    const accion = String(evento.action || '').toLowerCase();
    const metadata = evento.metadata && typeof evento.metadata === 'object'
      ? evento.metadata : {};

    if (accionesTomar.has(accion)) {
      registrarTendencia(evento, 'tomadas');
      const a = (asignacionesPorActividad.get(evento.activity_id) || [])
        .filter(x => x.collaborator_id === evento.actor_id &&
          Math.abs(new Date(x.taken_at).getTime() - new Date(evento.created_at).getTime()) < 5 * 60 * 1000)
        .sort((x, y) => Math.abs(new Date(x.taken_at) - new Date(evento.created_at)) - Math.abs(new Date(y.taken_at) - new Date(evento.created_at)));
      const asignacion = a[0];
      const persona = obtenerColaborador(
        asignacion?.collaborator_id || evento.actor_id,
        asignacion?.responsible_name
      );
      persona.tomadas += 1;
      continue;
    }

    let campo = null;
    if (accion === 'enviar_validacion' || accion === 'terminar' || accion === 'marcar_terminada') campo = 'terminadas';
    if (accion === 'validar') campo = 'validadas';
    if (accion === 'liberar') campo = 'liberadas';
    if (!campo) continue;
    registrarTendencia(evento, campo);

    let idResponsable = null;
    if (campo === 'validadas') {
      idResponsable = metadata.previous_responsible_id || metadata.responsible_id || null;
    }

    let candidatas = idResponsable
      ? (asignacionesPorActividad.get(evento.activity_id) || []).filter(a => a.collaborator_id === idResponsable)
      : asignacionActivaEn(evento.activity_id, evento.created_at);

    if (candidatas.length === 1) {
      const a = candidatas[0];
      const persona = obtenerColaborador(a.collaborator_id, a.responsible_name);
      persona[campo] += 1;
    } else {
      ambiguas[campo] += 1;
    }
  }

  const ids = [...new Set([...colaboradores.values()].map(x => x.collaborator_id).filter(Boolean))];
  if (ids.length) {
    const perfiles = await consultarTodosLosRegistros(
      supabase.from('profiles').select('id, full_name, email').in('id', ids),
      'PERFILES DE COLABORADORES'
    );
    const porId = new Map(perfiles.map(p => [p.id, p]));
    for (const persona of colaboradores.values()) {
      const perfil = persona.collaborator_id ? porId.get(persona.collaborator_id) : null;
      if (perfil) {
        persona.full_name = perfil.full_name || persona.full_name;
        persona.email = perfil.email || '';
      }
    }
  }

  const metricas = [...colaboradores.values()].sort((a, b) =>
    (b.validadas + b.terminadas + b.tomadas) - (a.validadas + a.terminadas + a.tomadas)
  );
  const totales = metricas.reduce((acc, m) => {
    acc.tomadas += m.tomadas;
    acc.terminadas += m.terminadas;
    acc.validadas += m.validadas;
    acc.liberadas += m.liberadas;
    return acc;
  }, { tomadas: 0, terminadas: 0, validadas: 0, liberadas: 0 });

  // La gráfica incluye también los días sin movimientos para que la línea
  // no conecte fechas separadas como si fueran consecutivas.
  const tendencia = [];
  const cursor = new Date();
  cursor.setUTCHours(12, 0, 0, 0);
  cursor.setUTCDate(cursor.getUTCDate() - dias + 1);
  for (let i = 0; i < dias; i += 1) {
    const fecha = claveFechaMexico(cursor);
    const punto = tendenciaPorFecha.get(fecha) || {
      fecha, tomadas: 0, terminadas: 0, validadas: 0, liberadas: 0
    };
    tendencia.push(punto);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  return { metricas, totales, ambiguas, tendencia, actualizadoEn: hasta };
}

async function responderMetricas(req, res, json = false) {
  const n = Number.parseInt(req.query.dias, 10);
  const dias = Number.isInteger(n) ? Math.min(Math.max(n, 1), 365) : 30;
  const resultado = await construirMetricasEventos(req.supabase, dias);
  if (json) return res.json({ ok: true, dias, ...resultado });
  return res.render('actividades/metricas', renderData(req, {
    title: 'Métricas de Productividad', dias, ...resultado
  }));
}

// Debe declararse antes de la ruta dinámica /:id.
router.get('/metricas/datos', async (req, res) => {
  try {
    return await responderMetricas(req, res, true);
  } catch (err) {
    console.error('ERROR API MÉTRICAS:', err);
    return res.status(500).json({ ok: false, error: 'No se pudieron actualizar las métricas.' });
  }
});

router.get('/metricas', async (req, res) => {
  try {
    return await responderMetricas(req, res, false);
  } catch (err) {
    console.error('ERROR MÉTRICAS:', err);
    return res.status(500).send('No se pudieron cargar las métricas');
  }
});

// ========================================
// MI TRABAJO
// ========================================

router.get('/mi-trabajo', async (req, res) => {
  try {
    const {
      data: misActividades,
      error
    } = await req.supabase
      .from('activities')
      .select('*')
      .eq('current_responsible_id', req.user.id)
      .in('status', [
        'en_proceso',
        'pendiente_validacion',
        'devuelta'
      ])
      .order('started_at', {
        ascending: false
      });

    if (error) {
      console.error('ERROR MI TRABAJO:', error);

      return res.status(500).send(
        'No se pudieron cargar tus actividades'
      );
    }

    return res.render(
      'actividades/mi-trabajo',
      renderData(req, {
        title: 'Mi trabajo',
        misActividades: misActividades || []
      })
    );

  } catch (err) {
    console.error('ERROR INTERNO MI TRABAJO:', err);

    return res.status(500).send('Error interno');
  }
});

// ========================================
// TABLERO KANBAN
// ========================================

router.get('/tablero', async (req, res) => {
  try {
    const selectActividades = `
      *,
      current_responsible:profiles!activities_current_responsible_id_fkey(
        full_name,
        email
      )
    `;

    const {
      data: activas,
      error: errorActivas
    } = await req.supabase
      .from('activities')
      .select(selectActividades)
      .in('status', ESTADOS_OPERATIVOS)
      .order('created_at', {
        ascending: false
      });

    if (errorActivas) {
      console.error(
        'ERROR CONSULTANDO ACTIVIDADES OPERATIVAS:',
        errorActivas
      );

      return res.status(500).send(
        'No se pudieron consultar las actividades operativas'
      );
    }

    const {
      data: validadas,
      error: errorValidadas
    } = await req.supabase
      .from('activities')
      .select(selectActividades)
      .eq('status', 'validada')
      .order('validated_at', {
        ascending: false,
        nullsFirst: false
      })
      .order('created_at', {
        ascending: false
      })
      .limit(15);

    if (errorValidadas) {
      console.error(
        'ERROR CONSULTANDO ACTIVIDADES VALIDADAS:',
        errorValidadas
      );

      return res.status(500).send(
        'No se pudieron consultar las actividades validadas'
      );
    }

    const columnas = {};

    ESTADOS_TABLERO.forEach(estado => {
      columnas[estado] = [];
    });

    const estadosEncontrados = {};

    (activas || []).forEach(actividad => {
      const estado = String(
        actividad.status || ''
      ).trim().toLowerCase();

      estadosEncontrados[estado] =
        (estadosEncontrados[estado] || 0) + 1;

      if (columnas[estado]) {
        columnas[estado].push(actividad);
      }
    });

    columnas.validada = validadas || [];

    Object.keys(columnas).forEach(estado => {
      columnas[estado].sort((a, b) => {
        const prioridadA = ORDEN_PRIORIDADES[a.priority] || 0;
        const prioridadB = ORDEN_PRIORIDADES[b.priority] || 0;

        if (prioridadA !== prioridadB) {
          return prioridadB - prioridadA;
        }

        return (
          new Date(b.created_at).getTime() -
          new Date(a.created_at).getTime()
        );
      });
    });

    console.log('========== DIAGNÓSTICO KANBAN ==========');
    console.log('Actividades operativas:', (activas || []).length);
    console.log('Estados encontrados:', estadosEncontrados);
    console.log('Disponibles:', columnas.disponible.length);
    console.log('En proceso:', columnas.en_proceso.length);
    console.log('Pendientes de validación:', columnas.pendiente_validacion.length);
    console.log('Devueltas:', columnas.devuelta.length);
    console.log('Validadas mostradas:', columnas.validada.length);
    console.log('========================================');

    return res.render(
      'actividades/tablero',
      renderData(req, {
        title: 'Tablero de Capturas',
        columnas
      })
    );

  } catch (err) {
    console.error('ERROR INTERNO TABLERO:', err);

    return res.status(500).send(
      'Error interno al cargar el tablero'
    );
  }
});

 // ========================================
 // VISOR DEL CORREO ORIGINAL
 // ========================================

router.get('/:id/correo-original', async (req, res) => {
  try {
    const activityId = req.params.id;

    // 1. Consultar el correo original con el cliente
    // autenticado, respetando los permisos existentes.
    const {
      data: activity,
      error: activityError
    } = await req.supabase
      .from('activities')
      .select('id, body_html, body_plain')
      .eq('id', activityId)
      .maybeSingle();

    if (activityError) {
      console.error(
        'ERROR CONSULTANDO CORREO ORIGINAL:',
        activityError
      );

      return res.status(500).send(
        'No se pudo consultar el correo original.'
      );
    }

    if (!activity) {
      return res.status(404).send(
        'Actividad no encontrada.'
      );
    }

    // 2. Obtener el contenido.
    let contenido = '';

    if (
      typeof activity.body_html === 'string' &&
      activity.body_html.trim()
    ) {
      contenido = extraerContenidoHtml(
        activity.body_html
      );
    } else if (
  typeof activity.body_plain === 'string' &&
  activity.body_plain.trim()
) {
  const textoOriginal = limpiarEnvolturaBodesa(
    activity.body_plain
  );

  contenido = `
    <pre style="
      white-space:pre-wrap;
      overflow-wrap:anywhere;
      font-family:Arial,Helvetica,sans-serif;
      font-size:14px;
    ">${escaparHtml(textoOriginal)}</pre>
  `;
    } else {
      contenido = `
        <p>No hay contenido original disponible.</p>
      `;
    }

    
    // 3. Consultar TODOS los adjuntos de la actividad.
    // No excluir los que tengan content_id NULL:
    // Outlook puede conservar el CID en el HTML,
    // aunque el webhook no lo haya registrado.
    const {
      data: adjuntos,
      error: attachmentsError
    } = await req.supabase
      .from('activity_attachments')
      .select(`
        id,
        file_path,
        file_name,
        mime_type,
        file_size,
        content_id,
        is_inline
      `)
      .eq('activity_id', activityId);

    if (attachmentsError) {
      console.error(
        'ERROR CONSULTANDO ADJUNTOS DEL CORREO:',
        attachmentsError
      );

      return res.status(500).send(
        'No se pudieron consultar los adjuntos del correo.'
      );
    }

    // 4. Generar URLs firmadas para los archivos.
    const admin = getSupabaseAdmin();
    const mapaCid = new Map();
    const urlsAdjuntos = [];

    for (const archivo of adjuntos || []) {
      if (!archivo.file_path) continue;

      const {
        data: signed,
        error: signedError
      } = await admin.storage
        .from('activity-attachments')
        .createSignedUrl(
          archivo.file_path,
          VIGENCIA_URL_ADJUNTOS,
          { download: false }
        );

      if (signedError || !signed?.signedUrl) {
        console.error(
          'ERROR GENERANDO URL DE ADJUNTO:',
          archivo.file_name,
          signedError?.message
        );

        continue;
      }

      const url = signed.signedUrl;

      urlsAdjuntos.push({
        archivo,
        url
      });

      const cid = normalizarContentId(
        archivo.content_id
      );

      if (cid) {
        mapaCid.set(cid, url);
      }
    }

    // 5. Resolver referencias CID.
    //
    // Primero se utiliza el Content-ID registrado.
    // Si no existe, se permite una asociación de respaldo
    // únicamente cuando:
    // - La referencia pertenece a una etiqueta IMG.
    // - La etiqueta contiene size.
    // - Existe exactamente una imagen almacenada
    //   con ese mismo tamaño.
    //
    // No se relacionan archivos por nombre solamente.

    const imagenes = urlsAdjuntos.filter(
      ({ archivo }) => {
        return String(
          archivo.mime_type || ''
        ).toLowerCase().startsWith('image/');
      }
    );

    contenido = contenido.replace(
      /<img\b[^>]*>/gi,
      (etiquetaImg) => {
        const coincidenciaSrc = etiquetaImg.match(
          /\bsrc\s*=\s*(["'])\s*cid:([^"']+)\1/i
        );

        if (!coincidenciaSrc) {
          return etiquetaImg;
        }

        const cid = normalizarContentId(
          coincidenciaSrc[2]
        );

        // Prioridad: asociación directa por Content-ID.
        let url = mapaCid.get(cid);

        if (!url) {
          const coincidenciaSize = etiquetaImg.match(
            /\bsize\s*=\s*(["']?)(\d+)\1/i
          );

          const sizeEsperado = coincidenciaSize
            ? Number(coincidenciaSize[2])
            : null;

          if (sizeEsperado !== null) {
            const candidatas = imagenes.filter(
              ({ archivo }) => {
                return Number(archivo.file_size) === sizeEsperado;
              }
            );

            if (candidatas.length === 1) {
              url = candidatas[0].url;

              console.info(
                'IMAGEN CID ASOCIADA POR TAMAÑO:',
                {
                  cid,
                  file_name: candidatas[0].archivo.file_name,
                  file_size: sizeEsperado
                }
              );
            } else {
              console.warn(
                'NO SE PUDO ASOCIAR IMAGEN CID:',
                {
                  cid,
                  sizeEsperado,
                  coincidencias: candidatas.length
                }
              );
            }
          }
        }

        if (!url) {
          // No borrar el CID. Así se conserva la referencia
          // original para diagnóstico.
          return etiquetaImg;
        }

        // Sustituir únicamente el valor de src.
        const urlSegura = url.replace(/&/g, '&amp;');

        return etiquetaImg.replace(
          coincidenciaSrc[0],
          `src="${urlSegura}"`
        );
      }
    );

    // 6. Construir documento aislado.
    const supabaseUrl = process.env.SUPABASE_URL;

    if (!supabaseUrl) {
      throw new Error('Falta SUPABASE_URL.');
    }

    const supabaseOrigin = new URL(supabaseUrl).origin;

    const documento = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">

<style>
  * {
    box-sizing: border-box;
  }

  body {
    margin: 0;
    padding: 20px;
    color: #222;
    background: #fff;
    font-family: Arial, Helvetica, sans-serif;
    overflow-wrap: anywhere;
  }

  img {
    max-width: 100%;
    height: auto;
  }

  table {
    max-width: 100%;
  }

  pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  @media (max-width: 600px) {
    body {
      padding: 12px;
    }

    table {
      width: 100% !important;
      max-width: 100% !important;
    }
  }
</style>
</head>
<body>
${contenido}
</body>
</html>`;

    // 7. Evitar caché y restringir los recursos externos.
    configurarRespuestaArchivo(res);

    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',

      'Content-Security-Policy':
        `sandbox; ` +
        `default-src 'none'; ` +
        `img-src ${supabaseOrigin} data:; ` +
        `style-src 'unsafe-inline'; ` +
        `font-src 'none'; ` +
        `media-src 'none'; ` +
        `connect-src 'none'; ` +
        `form-action 'none'; ` +
        `base-uri 'none'; ` +
        `frame-ancestors 'self'`
    });

    return res.status(200).send(documento);

  } catch (err) {
    console.error(
      'ERROR MOSTRANDO CORREO ORIGINAL:',
      err
    );

    return res.status(500).send(
      'Error al mostrar el correo original.'
    );
  }
});
// ========================================
// DETALLE DE ACTIVIDAD
// ========================================

router.get('/:id', async (req, res) => {
  try {
    const {
      data: activity,
      error
    } = await req.supabase
      .from('activities')
      .select(`
        *,
        current_responsible:profiles!activities_current_responsible_id_fkey(
          full_name,
          email
        ),
        history:activity_history(
          *,
          actor:profiles!activity_history_actor_id_fkey(
            full_name,
            email
          )
        ),
        attachments:activity_attachments(*)
      `)
      .eq('id', req.params.id)
      .maybeSingle();

    if (error) {
      console.error('ERROR AL CARGAR DETALLE:', error);

      return res.status(500).send(
        'Error al cargar la actividad'
      );
    }

    if (!activity) {
      return res.status(404).send(
        'Actividad no encontrada'
      );
    }

    activity.history = (activity.history || []).sort(
      (a, b) =>
        new Date(b.created_at).getTime() -
        new Date(a.created_at).getTime()
    );

    activity.attachments = (
      activity.attachments || []
    ).sort(
      (a, b) =>
        new Date(a.created_at).getTime() -
        new Date(b.created_at).getTime()
    );

    return res.render(
  'actividades/detalle',
  renderData(req, {
    title: activity.title,
    activity,
    correoOriginalUrl:
      `${baseUrl(req)}/${activity.id}/correo-original`
  })
);

  } catch (err) {
    console.error('ERROR DETALLE:', err);

    return res.status(500).send('Error');
  }
});

// ========================================
// EDITAR ACTIVIDAD (SOLO ADMIN)
// ========================================

router.post('/:id/editar', requireAdmin, async (req, res) => {
  try {
    const activityId = req.params.id;

    const {
      data: anterior,
      error: readError
    } = await req.supabase
      .from('activities')
      .select('*')
      .eq('id', activityId)
      .maybeSingle();

    if (readError) {
      console.error(
        'ERROR CONSULTANDO ACTIVIDAD PARA EDITAR:',
        readError
      );

      return res.status(500).send(
        'No se pudo consultar la actividad'
      );
    }

    if (!anterior) {
      return res.status(404).send(
        'Actividad no encontrada'
      );
    }

    if (anterior.status === 'cancelada') {
      return res.status(400).send(
        'No se pueden editar actividades canceladas'
      );
    }

    const title = String(
      req.body?.title || ''
    ).trim();

    if (!title) {
      return res.status(400).send(
        'El título de la actividad es obligatorio'
      );
    }

    const priority = String(
      req.body?.priority || ''
    ).toLowerCase();

    if (!PRIORIDADES_VALIDAS.includes(priority)) {
      return res.status(400).send(
        'Prioridad no válida'
      );
    }

    let quantity = null;

    if (
      req.body?.quantity !== undefined &&
      String(req.body.quantity).trim() !== ''
    ) {
      quantity = Number(req.body.quantity);

      if (!Number.isInteger(quantity) || quantity < 0) {
        return res.status(400).send(
          'La cantidad debe ser un entero mayor o igual a cero'
        );
      }
    }

    const cambios = {
      title,

      requester_name:
        req.body?.requester_name !== undefined
          ? textoOpcional(req.body.requester_name)
          : anterior.requester_name,

      requester_email:
        req.body?.requester_email !== undefined
          ? textoOpcional(req.body.requester_email)
          : anterior.requester_email,

      activity_type:
        req.body?.activity_type !== undefined
          ? textoOpcional(req.body.activity_type)
          : anterior.activity_type,

      quantity:
        req.body?.quantity !== undefined
          ? quantity
          : anterior.quantity,

      priority,

      observations:
        req.body?.observations !== undefined
          ? textoOpcional(req.body.observations)
          : anterior.observations,

      updated_at: new Date().toISOString()
    };

    const camposAuditables = [
      'title',
      'requester_name',
      'requester_email',
      'activity_type',
      'quantity',
      'priority',
      'observations'
    ];

    const modificaciones = {};

    camposAuditables.forEach(campo => {
      const valorAnterior = anterior[campo] ?? null;
      const valorNuevo = cambios[campo] ?? null;

      if (valorAnterior !== valorNuevo) {
        modificaciones[campo] = {
          anterior: valorAnterior,
          nuevo: valorNuevo
        };
      }
    });

    if (Object.keys(modificaciones).length === 0) {
      return res.redirect(
        303,
        `${baseUrl(req)}/${activityId}`
      );
    }

    const {
      error: updateError
    } = await req.supabase
      .from('activities')
      .update(cambios)
      .eq('id', activityId);

    if (updateError) {
      console.error(
        'ERROR ACTUALIZANDO ACTIVIDAD:',
        updateError
      );

      return res.status(500).send(
        'No se pudieron guardar los cambios'
      );
    }

    const {
      error: historyError
    } = await req.supabase
      .from('activity_history')
      .insert({
        activity_id: activityId,
        actor_id: req.user.id,
        action: 'actividad_editada',
        previous_status: anterior.status,
        new_status: anterior.status,
        comments: 'Actividad modificada por el administrador',
        metadata: {
          cambios: modificaciones
        }
      });

    if (historyError) {
      console.error(
        'ERROR REGISTRANDO EDICIÓN EN HISTORIAL:',
        historyError
      );

      return res.status(500).send(
        'Los cambios se guardaron, pero no se pudo registrar la modificación en el historial. Contacta al administrador del sistema.'
      );
    }

    return res.redirect(
      303,
      `${baseUrl(req)}/${activityId}`
    );

  } catch (err) {
    console.error('ERROR EDITAR ACTIVIDAD:', err);

    return res.status(500).send(
      'Error interno al editar actividad'
    );
  }
});

// ========================================
// CANCELAR ACTIVIDAD (SOLO ADMIN)
// ========================================

router.post('/:id/eliminar', requireAdmin, async (req, res) => {
  try {
    const activityId = req.params.id;

    const reason = String(
      req.body?.cancellation_reason || ''
    ).trim();

    if (!reason) {
      return res.status(400).send(
        'Debes indicar el motivo de cancelación'
      );
    }

    const { error } = await req.supabase.rpc(
      'cancelar_actividad',
      {
        p_activity_id: activityId,
        p_reason: reason
      }
    );

    if (error) {
      console.error('ERROR CANCELANDO ACTIVIDAD:', error);

      const message = error.message || '';

      if (message.includes('Actividad no encontrada')) {
        return res.status(404).send(
          'Actividad no encontrada'
        );
      }

      if (message.includes('ya está cancelada')) {
        return res.status(400).send(
          'La actividad ya se encuentra cancelada'
        );
      }

      if (message.includes('motivo')) {
        return res.status(400).send(
          'Debes indicar el motivo de cancelación'
        );
      }

      return res.status(400).send(
        message || 'No se pudo cancelar la actividad'
      );
    }

    return res.redirect(
      303,
      `${baseUrl(req)}/${activityId}`
    );

  } catch (err) {
    console.error('ERROR CANCELAR ACTIVIDAD:', err);

    return res.status(500).send(
      'Error interno al cancelar la actividad'
    );
  }
});

// ========================================
// DESVALIDAR ACTIVIDAD (SOLO ADMIN)
// ========================================

router.post('/:id/desvalidar', requireAdmin, async (req, res) => {
  try {
    const activityId = req.params.id;

    const reason = String(
      req.body?.reason || ''
    ).trim();

    if (!reason) {
      return res.status(400).send(
        'Debes indicar el motivo de la desvalidación'
      );
    }

    const { error } = await req.supabase.rpc(
      'desvalidar_actividad',
      {
        p_activity_id: activityId,
        p_reason: reason
      }
    );

    if (error) throw error;

    return res.redirect(
      303,
      `${baseUrl(req)}/${activityId}`
    );

  } catch (err) {
    console.error('ERROR DESVALIDAR ACTIVIDAD:', err);

    return res.status(400).send(
      err.message || 'No se pudo desvalidar la actividad'
    );
  }
});

// ========================================
// REACTIVAR ACTIVIDAD CANCELADA (SOLO ADMIN)
// ========================================

router.post('/:id/reactivar', requireAdmin, async (req, res) => {
  try {
    const activityId = req.params.id;

    const reason = String(
      req.body?.reason || ''
    ).trim();

    const mode = String(
      req.body?.mode || ''
    ).trim();

    if (!reason) {
      return res.status(400).send(
        'Debes indicar el motivo de la reactivación'
      );
    }

    if (!['disponible', 'responsable'].includes(mode)) {
      return res.status(400).send(
        'Selecciona una modalidad de reactivación válida'
      );
    }

    const { error } = await req.supabase.rpc(
      'reactivar_actividad',
      {
        p_activity_id: activityId,
        p_keep_responsible: mode === 'responsable',
        p_reason: reason
      }
    );

    if (error) throw error;

    return res.redirect(
      303,
      `${baseUrl(req)}/${activityId}`
    );

  } catch (err) {
    console.error('ERROR REACTIVAR ACTIVIDAD:', err);

    return res.status(400).send(
      err.message || 'No se pudo reactivar la actividad'
    );
  }
});

// ========================================
// VISUALIZAR ADJUNTO
// ========================================

router.get(
  '/:id/adjunto/:attachmentId/ver',
  async (req, res) => {
    try {
      const {
        data: att,
        error
      } = await req.supabase
        .from('activity_attachments')
        .select(`
          id,
          activity_id,
          file_path,
          file_name,
          mime_type
        `)
        .eq('id', req.params.attachmentId)
        .eq('activity_id', req.params.id)
        .maybeSingle();

      if (error) {
        console.error(
          'ERROR AL BUSCAR ADJUNTO PARA VISUALIZAR:',
          error
        );

        return res.status(500).send(
          'Error al consultar el archivo'
        );
      }

      if (!att) {
        return res.status(404).send(
          'Archivo no encontrado'
        );
      }

      if (!att.file_path) {
        return res.status(404).send(
          'El archivo no tiene una ruta válida'
        );
      }

      const admin = getSupabaseAdmin();

      // Genera una URL firmada nueva en cada solicitud.
      // Vigencia: una hora.
      const {
        data: signed,
        error: signError
      } = await admin.storage
        .from('activity-attachments')
        .createSignedUrl(
          att.file_path,
          VIGENCIA_URL_ADJUNTOS,
          {
            download: false
          }
        );

      if (signError || !signed?.signedUrl) {
        console.error(
          'ERROR AL GENERAR URL DE VISUALIZACIÓN:',
          signError?.message || 'URL firmada no generada'
        );

        return res.status(500).send(
          'No se pudo generar el enlace para visualizar el archivo'
        );
      }

      // Evita reutilizar redirecciones antiguas.
      configurarRespuestaArchivo(res);

      return res.redirect(
        302,
        signed.signedUrl
      );

    } catch (err) {
      console.error(
        'ERROR AL VISUALIZAR ADJUNTO:',
        err
      );

      return res.status(500).send(
        'Error al visualizar el archivo'
      );
    }
  }
);

// ========================================
// DESCARGAR ADJUNTO
// ========================================

router.get(
  '/:id/adjunto/:attachmentId',
  async (req, res) => {
    try {
      const {
        data: att,
        error
      } = await req.supabase
        .from('activity_attachments')
        .select(`
          id,
          activity_id,
          file_path,
          file_name
        `)
        .eq('id', req.params.attachmentId)
        .eq('activity_id', req.params.id)
        .maybeSingle();

      if (error) {
        console.error(
          'ERROR AL BUSCAR ADJUNTO:',
          error
        );

        return res.status(500).send(
          'Error al consultar el archivo'
        );
      }

      if (!att) {
        return res.status(404).send(
          'Archivo no encontrado'
        );
      }

      if (!att.file_path) {
        return res.status(404).send(
          'El archivo no tiene una ruta válida'
        );
      }

      const admin = getSupabaseAdmin();

      // Genera una URL firmada nueva en cada solicitud.
      // Vigencia: una hora.
      const {
        data: signed,
        error: signError
      } = await admin.storage
        .from('activity-attachments')
        .createSignedUrl(
          att.file_path,
          VIGENCIA_URL_ADJUNTOS,
          {
            download: att.file_name || true
          }
        );

      if (signError || !signed?.signedUrl) {
        console.error(
          'ERROR AL GENERAR URL DE DESCARGA:',
          signError?.message || 'URL firmada no generada'
        );

        return res.status(500).send(
          'No se pudo generar el enlace de descarga'
        );
      }

      // Evita reutilizar redirecciones antiguas.
      configurarRespuestaArchivo(res);

      return res.redirect(
        302,
        signed.signedUrl
      );

    } catch (err) {
      console.error(
        'ERROR AL DESCARGAR ADJUNTO:',
        err
      );

      return res.status(500).send(
        'Error al descargar el archivo'
      );
    }
  }
);

// ========================================
// TOMAR ACTIVIDAD
// ========================================

router.post('/:id/tomar', async (req, res) => {
  try {
    const responsibleName = String(
      req.body?.responsible_name || ''
    ).trim();

    if (!responsibleName) {
      return res.redirect(
        303,
        `${baseUrl(req)}?error=${encodeURIComponent('Debes escribir el nombre del responsable.')}`
      );
    }

    if (responsibleName.length > 120) {
      return res.redirect(
        303,
        `${baseUrl(req)}?error=${encodeURIComponent('El nombre no puede superar los 120 caracteres.')}`
      );
    }

    const { error } = await req.supabase.rpc(
      'tomar_actividad',
      {
        p_activity_id: req.params.id,
        p_responsible_name: responsibleName
      }
    );

    if (error) throw error;

    return res.redirect(
      303,
      baseUrl(req)
    );

  } catch (err) {
    console.error('ERROR TOMAR ACTIVIDAD:', err);

    return res.status(400).send(
      err.message || 'No se pudo tomar la actividad'
    );
  }
});

// ========================================
// MARCAR ACTIVIDAD COMO TERMINADA
// ========================================

router.post('/:id/terminar', async (req, res) => {
  try {
    const { error } = await req.supabase.rpc(
      'marcar_terminada',
      {
        p_activity_id: req.params.id
      }
    );

    if (error) throw error;

    return res.redirect(
      303,
      baseUrl(req)
    );

  } catch (err) {
    console.error('ERROR TERMINAR ACTIVIDAD:', err);

    return res.status(400).send(
      err.message || 'No se pudo terminar la actividad'
    );
  }
});

// ========================================
// VALIDAR ACTIVIDAD (SOLO ADMIN)
// ========================================

router.post('/:id/validar', requireAdmin, async (req, res) => {
  try {
    const { error } = await req.supabase.rpc(
      'validar_actividad',
      {
        p_activity_id: req.params.id
      }
    );

    if (error) throw error;

    return res.redirect(
      303,
      baseUrl(req)
    );

  } catch (err) {
    console.error('ERROR VALIDAR ACTIVIDAD:', err);

    return res.status(400).send(
      err.message || 'No se pudo validar la actividad'
    );
  }
});

// ========================================
// LIBERAR ACTIVIDAD
// ========================================

router.post('/:id/liberar', async (req, res) => {
  try {
    const reason = String(
      req.body?.reason || ''
    ).trim() || null;

    const { error } = await req.supabase.rpc(
      'liberar_actividad',
      {
        p_activity_id: req.params.id,
        p_reason: reason
      }
    );

    if (error) throw error;

    return res.redirect(
      303,
      baseUrl(req)
    );

  } catch (err) {
    console.error('ERROR LIBERAR ACTIVIDAD:', err);

    return res.status(400).send(
      err.message || 'No se pudo liberar'
    );
  }
});

// ========================================
// DEVOLVER ACTIVIDAD (SOLO ADMIN)
// ========================================

router.post('/:id/devolver', requireAdmin, async (req, res) => {
  try {
    const reason = String(
      req.body?.reason || ''
    ).trim() || 'Devuelta';

    const { error } = await req.supabase.rpc(
      'devolver_actividad',
      {
        p_activity_id: req.params.id,
        p_reason: reason
      }
    );

    if (error) throw error;

    return res.redirect(
      303,
      baseUrl(req)
    );

  } catch (err) {
    console.error('ERROR DEVOLVER ACTIVIDAD:', err);

    return res.status(400).send(
      err.message || 'No se pudo devolver'
    );
  }
});

module.exports = router;
