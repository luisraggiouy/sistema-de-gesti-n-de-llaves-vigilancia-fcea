import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from 'react';
import { SolicitudLlave, Lugar, ordenNatural } from '@/data/fceaData';
import pb, { useConnectionStore, startReconnectionAttempts } from '@/lib/pocketbase';
import { useToast } from '@/hooks/use-toast';
import { registrarError } from '@/lib/errorLog';
import { getVisorSnapshot } from '@/lib/visorSnapshot';

interface AccionUndo {
  id: string;
  solicitudId: string;
  tipo: 'entrega' | 'devolucion';
  vigilante: string;
  timestamp: Date;
  expiresAt: Date;
}

interface SolicitudesContextType {
  solicitudes: SolicitudLlave[];
  lugares: Lugar[];
  lugaresDisponibles: Lugar[];
  solicitudesPendientes: SolicitudLlave[];
  solicitudesEntregadas: SolicitudLlave[];
  solicitudesDevueltas: SolicitudLlave[];
  accionesUndo: AccionUndo[];
  isLoading: boolean;
  isConnected: boolean;
  lastUpdated: Date | null;
  agregarSolicitud: (solicitud: Omit<SolicitudLlave, 'id'>) => Promise<SolicitudLlave | undefined>;
  agregarSolicitudes: (lugares: Lugar[], usuario: { nombre: string; celular: string; tipo: string; departamento?: string; nombreEmpresa?: string }) => Promise<void>;
  actualizarSolicitud: (id: string, datos: Partial<SolicitudLlave>) => Promise<void>;
  eliminarSolicitud: (id: string) => Promise<void>;
  cargarSolicitudes: () => Promise<void>;
  cargarLugares: () => Promise<void>;
  refrescarDatos: () => Promise<void>;
  entregarLlave: (solicitudId: string, vigilante: string) => Promise<AccionUndo | undefined>;
  devolverLlave: (solicitudId: string, vigilante: string) => Promise<AccionUndo | undefined>;
  intercambiarLlave: (solicitudId: string, vigilante: string, nuevoUsuario: { nombre: string; celular: string; tipo: string }) => Promise<void>;
  intercambiarPorLugar: (lugarId: string, nuevoUsuario: { nombre: string; celular: string; tipo: string }) => boolean;
  deshacerAccion: (undoId: string) => boolean;
  getUndoParaSolicitud: (solicitudId: string) => AccionUndo | undefined;
  agregarLlave: (lugar: Omit<Lugar, 'id'>) => Promise<void>;
  quitarLlave: (lugarId: string) => Promise<void>;
  modificarLlave: (lugarId: string, datos: Partial<Lugar>) => Promise<void>;
  actualizarNotas: (solicitudId: string, notas: string) => void;
}

const UNDO_TIMEOUT_MS = 1 * 60 * 1000; // 1 minuto (bajado de 2 min el 2026-08-30)
const SolicitudesContext = createContext<SolicitudesContextType | undefined>(undefined);

// Mapea un record de la coleccion 'lugares' de PocketBase al tipo Lugar.
// Se reutiliza en la carga inicial (cargarLugares), en el alta optimista
// (agregarLlave) y en la suscripcion realtime, para que el mapeo sea unico
// y consistente en las tres rutas.
function mapLugarRecord(r: any): Lugar {
  const filaRaw = r.fila;
  const filaNum =
    filaRaw !== undefined && filaRaw !== null && filaRaw !== ''
      ? (typeof filaRaw === 'string' ? parseInt(filaRaw) : filaRaw)
      : undefined;
  return {
    id: r.id,
    nombre: r.nombre,
    tipo: r.tipo,
    disponible: r.disponible ?? true,
    edificio: r.edificio ?? '',
    tablero: r.tablero ?? 'Tablero Principal',
    ubicacion: {
      zona: r.zona ?? 'Fondo',
      fila: filaNum,
      columna: r.columna || undefined,
    },
    esHibrido: r.es_hibrido ?? false,
  };
}

// Inserta o reemplaza un lugar por id (upsert deduplicado) manteniendo el
// orden natural por nombre. Evita filas duplicadas cuando llega el "eco" del
// propio evento realtime tras un alta local (aprendizaje del FIX de
// duplicados de usuarios del 31/07).
function upsertLugar(lista: Lugar[], nuevo: Lugar): Lugar[] {
  const sinDup = lista.filter(l => l.id !== nuevo.id);
  sinDup.push(nuevo);
  sinDup.sort((a, b) => ordenNatural(a.nombre, b.nombre));
  return sinDup;
}

// Compara dos listas de lugares (ambas ordenadas por nombre) para decidir si
// vale la pena hacer setLugares. Lo usa el polling de respaldo de 3s para no
// generar re-renders/parpadeos cuando nada cambio.
function mismaListaLugares(a: Lugar[], b: Lugar[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.nombre !== y.nombre ||
      x.tipo !== y.tipo ||
      x.disponible !== y.disponible ||
      x.edificio !== y.edificio ||
      x.tablero !== y.tablero ||
      x.esHibrido !== y.esHibrido ||
      x.ubicacion.zona !== y.ubicacion.zona ||
      x.ubicacion.fila !== y.ubicacion.fila ||
      x.ubicacion.columna !== y.ubicacion.columna
    ) {
      return false;
    }
  }
  return true;
}

// Compara dos listas de solicitudes (ya en el mismo orden que devuelve el
// servidor: `-created`) para decidir si vale la pena hacer setSolicitudes.
// Fix 2026-10-03: el polling corre cada 3s; sin esta guarda, cada poll hacia un
// setSolicitudes con un array nuevo aunque los datos fueran identicos, lo que
// re-renderiza las tarjetas del Monitor (sueltan su candado anti-doble-click y
// parpadean). Comparamos solo los campos que cambian al operar una llave.
function mismaListaSolicitudes(a: SolicitudLlave[], b: SolicitudLlave[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.estado !== y.estado ||
      x.entregadoPor !== y.entregadoPor ||
      x.recibidoPor !== y.recibidoPor ||
      x.notas !== y.notas ||
      x.esIntercambio !== y.esIntercambio ||
      x.usuario?.nombre !== y.usuario?.nombre ||
      (x.horaEntrega?.getTime?.() ?? 0) !== (y.horaEntrega?.getTime?.() ?? 0) ||
      (x.horaDevolucion?.getTime?.() ?? 0) !== (y.horaDevolucion?.getTime?.() ?? 0)
    ) {
      return false;
    }
  }
  return true;
}

export function SolicitudesProvider({ children }: { children: React.ReactNode }) {
  const { toast } = useToast();
  const [solicitudes, setSolicitudes] = useState<SolicitudLlave[]>([]);
  const [lugares, setLugares] = useState<Lugar[]>([]);
  const [accionesUndo, setAccionesUndo] = useState<AccionUndo[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const accionesUndoRef = useRef<AccionUndo[]>([]);
  const notasPendientesRef = useRef<Record<string, string>>({});
  // Fix 2026-10-03 (reflote por polling): cambios optimistas EN VUELO.
  // El sistema NO usa realtime para 'solicitudes', usa polling cada 3s
  // (cargarSolicitudes). En la LAN de facultad la escritura a PocketBase tarda
  // 1-2s; en esa ventana el servidor TODAVIA devuelve la solicitud con el estado
  // viejo. Como cargarSolicitudes hace setSolicitudes(lista) con TODO lo que vino
  // del server, un poll disparado en esa ventana PISA el cambio optimista y la
  // tarjeta REAPARECE ("reflota"). El vigilante vuelve a clickear y el 2do click
  // cae en otra llave. Para evitarlo guardamos aca, por id de solicitud, el estado
  // que esperamos que tenga el server. Mientras el server no refleje ese estado
  // (y no venza el timeout), cargarSolicitudes MANTIENE la version local y no deja
  // que el poll reflote la tarjeta. Clave: id -> { estado, expiraEn }.
  const cambiosEnVueloRef = useRef<Record<string, { estado: string; expiraEn: number }>>({});
  // Fix 2026-11-29b: ids ELIMINADOS localmente (eliminarSolicitud). El merge del
  // poll/refetch NO debe re-agregarlos aunque un getFullList incompleto todavia
  // los devuelva un instante. Clave: id -> expiraEn. TTL corto: cuando el server
  // ya no lo devuelve de forma estable, deja de hacer falta protegerlo.
  const eliminadosRecientesRef = useRef<Record<string, number>>({});
  // ids creados localmente MUY recientes: se conservan si el fetch de respaldo
  // vino incompleto (paginacion), para no parpadear. TTL corto.
  const creadosRecientesRef = useRef<Record<string, number>>({});
  // Timeout de seguridad: si el server nunca confirma (p.ej. se perdio el update),
  // a los 15s dejamos de proteger el cambio para no congelar la UI con un estado
  // que quizas nunca se guardo.
  const EN_VUELO_TTL_MS = 15000;
  const isBackgroundRefreshRef = useRef(false);
  const lugaresRef = useRef<Lugar[]>([]);
  // Espejo del estado `solicitudes` para leerlo sin dependencias en callbacks
  // (igual criterio que lugaresRef). Lo usa cargarSolicitudes para: (a) conservar
  // la version local de un cambio en vuelo, y (b) comparar si la lista cambio.
  const solicitudesRef = useRef<SolicitudLlave[]>([]);

  // Mapeo record (PocketBase) -> SolicitudLlave. UNICA fuente de verdad del
  // mapeo, usada tanto por cargarSolicitudes (polling / getFullList) como por
  // la suscripcion realtime (fix latencia instantanea 2026-11-05): asi el
  // evento SSE puede pintar la fila YA con exactamente el mismo formato, sin
  // duplicar logica fragil (fechas UTC, lugarReal, usuario, notas en vuelo...).
  // Es estable (useCallback []): lee lugaresRef/notasPendientesRef, no estado.
  const mapSolicitudRecord = useCallback((r: any): SolicitudLlave => {
    // Look up the actual lugar from loaded lugares to get full location data
    // Try by ID first, then by name as fallback (IDs may change after re-sync)
    const lugarReal = lugaresRef.current.find(l => l.id === r.lugar_id)
      || lugaresRef.current.find(l => l.nombre === r.lugar_nombre);
    return {
      id: r.id,
      lugar: lugarReal ? { ...lugarReal, disponible: false } : {
        id: r.lugar_id ?? r.id,
        nombre: r.lugar_nombre ?? '',
        tipo: r.tipo_lugar ?? 'Salón',
        disponible: false,
        edificio: r.edificio ?? '',
        tablero: 'Tablero Principal' as const,
        ubicacion: { zona: 'Fondo' as const },
        esHibrido: false,
      },
      usuario: {
        nombre: r.usuario_nombre ?? '',
        celular: r.usuario_celular ?? '',
        tipo: r.tipo_usuario ?? 'Docente',
        departamento: r.departamento || undefined,
        nombreEmpresa: r.nombre_empresa || undefined,
      },
      terminal: r.terminal ?? 'terminal',
      // Fix 2026-08-28: normalizar el espacio a "T" (igual que `created`) para
      // que new Date() parsee la fecha como UTC en todos los navegadores.
      horaSolicitud: r.hora_solicitud ? new Date(String(r.hora_solicitud).replace(' ', 'T')) : new Date(),
      horaCreacionServidor: r.created
        ? new Date(String(r.created).replace(' ', 'T'))
        : undefined,
      horaEntrega: r.hora_entrega ? new Date(String(r.hora_entrega).replace(' ', 'T')) : undefined,
      horaDevolucion: r.hora_devolucion ? new Date(String(r.hora_devolucion).replace(' ', 'T')) : undefined,
      entregadoPor: r.entregado_por || undefined,
      recibidoPor: r.recibido_por || undefined,
      estado: r.estado ?? 'pendiente',
      turno: r.turno,
      notas: notasPendientesRef.current[r.id] ?? r.notas ?? undefined,
      esIntercambio: r.es_intercambio ?? false,
      lugarId: r.lugar_id ?? '',
      usuarioAnterior: r.usuario_anterior_nombre ? {
        nombre: r.usuario_anterior_nombre,
        celular: r.usuario_anterior_celular || '',
        tipo: r.usuario_anterior_tipo || 'Empresa',
        departamento: r.usuario_anterior_departamento || undefined,
        nombreEmpresa: r.usuario_anterior_empresa || undefined
      } : undefined,
    };
  }, []);

  // Get connection status from the store
  const isConnected = useConnectionStore(state => state.isConnected);
  const checkConnection = useConnectionStore(state => state.checkConnection);

  useEffect(() => {
    accionesUndoRef.current = accionesUndo;
  }, [accionesUndo]);

  // Mantener el espejo de solicitudes siempre al dia. Asi los cambios optimistas
  // y los rollbacks hechos con setSolicitudes (en actualizarSolicitud, etc.)
  // quedan reflejados en el ref sin tener que actualizarlo manualmente en cada
  // punto, y cargarSolicitudes siempre compara/mergea contra lo ultimo.
  useEffect(() => {
    solicitudesRef.current = solicitudes;
  }, [solicitudes]);
  
  // Monitor connection status - reconnect silently without spamming toasts
  const wasConnectedRef = useRef(true);
  const connectionLostTimerRef = useRef<NodeJS.Timeout | null>(null);
  
  useEffect(() => {
    if (!isConnected) {
      // Only show toast if we were previously connected AND it's been more than 10 seconds
      // This prevents toast spam when waking from sleep
      if (wasConnectedRef.current && !connectionLostTimerRef.current) {
        connectionLostTimerRef.current = setTimeout(() => {
          // Only show if still disconnected after 10 seconds
          if (!useConnectionStore.getState().isConnected) {
            toast({
              title: "Conexión perdida",
              description: "Intentando reconectar automáticamente...",
              variant: "destructive",
              duration: 5000,
            });
          }
          connectionLostTimerRef.current = null;
        }, 10000);
      }
      wasConnectedRef.current = false;
      startReconnectionAttempts();
    } else {
      // Clear the timer if we reconnected before 10 seconds
      if (connectionLostTimerRef.current) {
        clearTimeout(connectionLostTimerRef.current);
        connectionLostTimerRef.current = null;
      }
      wasConnectedRef.current = true;
    }
  }, [isConnected, toast]);

  const cargarLugares = useCallback(async () => {
    if (!isConnected) {
      await checkConnection();
      if (!getVisorSnapshot() && !isConnected) return;
    }
    
    // Only show loading indicator if this is not a background refresh
    if (!isBackgroundRefreshRef.current) {
      setIsLoading(true);
    }
    
    try {
      // Modo VISOR OFFLINE: no hay coleccion de lugares embebida (el historial
      // usa lugar_nombre del propio registro). Devolvemos lista vacia.
      const records = getVisorSnapshot() ? [] : await pb.collection('lugares').getFullList();

      const lista: Lugar[] = records.map(mapLugarRecord);
      lista.sort((a, b) => ordenNatural(a.nombre, b.nombre));
      // Solo actualizar el estado si la lista cambio de verdad. Asi el polling
      // de respaldo de 3s no genera re-renders/parpadeos innecesarios en las
      // terminales cuando no hubo altas/ediciones/bajas de llaves.
      if (!mismaListaLugares(lugaresRef.current, lista)) {
        setLugares(lista);
        lugaresRef.current = lista;
      }
      setLastUpdated(new Date());
    } catch (e) {
      console.error('Error cargando lugares:', e);
      // No mostrar toast - las cargas automáticas fallan silenciosamente
      // El usuario verá el indicador de "sin conexión" si persiste
    } finally {
      if (!isBackgroundRefreshRef.current) {
        setIsLoading(false);
      }
    }
  }, [isConnected, checkConnection, toast]);

  const cargarSolicitudes = useCallback(async () => {
    const snap = getVisorSnapshot();
    if (!snap && !isConnected) {
      await checkConnection();
      if (!isConnected) return;
    }
    
    // Only show loading indicator if this is not a background refresh
    if (!isBackgroundRefreshRef.current) {
      setIsLoading(true);
    }
    
    try {
      // Modo VISOR OFFLINE: usar el snapshot embebido y no tocar PocketBase.
      const records = snap
        ? snap.solicitudes
        : await pb.collection('solicitudes').getFullList({ sort: '-created' });

      // Mapeo centralizado (misma fuente de verdad que usa el realtime).
      const lista: SolicitudLlave[] = records.map((r: any) => mapSolicitudRecord(r));

      // Fix 2026-10-03 (reflote por polling): antes de volcar la lista del
      // servidor, respetamos los cambios optimistas EN VUELO. Si una solicitud
      // tiene un cambio local reciente (ej. recien la entregamos -> 'entregada')
      // pero el servidor TODAVIA la devuelve con el estado viejo (ej.
      // 'pendiente') porque aun no termino de escribir, mantenemos la version
      // local (buscandola en el estado actual) para que el poll no la refloten.
      // Cuando el servidor ya refleja el estado esperado, limpiamos el registro
      // en vuelo (el server ya es la verdad). Tambien limpiamos por timeout.
      const ahora = Date.now();
      const enVuelo = cambiosEnVueloRef.current;
      let hayEnVuelo = false;
      for (const k in enVuelo) {
        if (enVuelo[k].expiraEn <= ahora) { delete enVuelo[k]; } else { hayEnVuelo = true; }
      }
      let listaFinal = lista;
      if (hayEnVuelo) {
        listaFinal = lista.map(sServidor => {
          const pend = enVuelo[sServidor.id];
          if (!pend) return sServidor;
          if (sServidor.estado === pend.estado) {
            // El servidor YA confirmo el estado esperado -> ya no hace falta
            // proteger: dejamos la version del servidor y limpiamos el registro.
            delete enVuelo[sServidor.id];
            return sServidor;
          }
          // El servidor todavia no refleja el cambio: conservamos la version
          // LOCAL (la que ya movimos optimistamente) para no reflotar la tarjeta.
          const local = solicitudesRef.current.find(x => x.id === sServidor.id);
          return local ?? sServidor;
        });
      }

      // Fix 2026-11-29 (parpadeo aparece/desaparece/reaparece):
      // El getFullList de respaldo, con miles de solicitudes, a veces vuelve
      // con filas FALTANTES del borde por inconsistencia de paginacion bajo
      // carga. Como antes haciamos setSolicitudes(lista) con TODO lo del
      // server, esa lista incompleta QUITABA filas que SI existen (y que el
      // realtime habia pintado bien) -> la tarjeta desaparecia 1-3s y al
      // siguiente poll reaparecia.
      //
      // Reconciliacion correcta (fix 2026-11-29b):
      //   - El server MANDA: su lista define que filas existen (permite BORRAR).
      //   - PERO un getFullList puede venir incompleto por paginacion bajo carga
      //     (miles de filas) y dejar afuera alguna fila que SI existe -> para no
      //     parpadear, conservamos una fila local ausente SOLO si fue creada
      //     localmente hace muy poco (creadosRecientesRef).
      //   - NUNCA re-agregamos una fila ELIMINADA localmente hace poco, aunque el
      //     fetch incompleto todavia la devuelva (eliminadosRecientesRef).
      const ahoraMerge = Date.now();
      for (const k in eliminadosRecientesRef.current) {
        if (eliminadosRecientesRef.current[k] < ahoraMerge) delete eliminadosRecientesRef.current[k];
      }
      for (const k in creadosRecientesRef.current) {
        if (creadosRecientesRef.current[k] < ahoraMerge) delete creadosRecientesRef.current[k];
      }
      const idsServer = new Set(listaFinal.map(s => s.id));
      // Base = lo que trajo el server (sin lo borrado localmente recien).
      const resultado: SolicitudLlave[] = listaFinal.filter(s => !eliminadosRecientesRef.current[s.id]);
      // Agregar filas locales que el server NO trajo PERO son creaciones recientes
      // (todavia no indexadas por el getFullList) y no fueron borradas.
      for (const s of solicitudesRef.current) {
        if (!idsServer.has(s.id) && creadosRecientesRef.current[s.id] && !eliminadosRecientesRef.current[s.id]) {
          resultado.unshift(s); // reciente -> arriba (orden -created)
        }
      }

      if (!mismaListaSolicitudes(solicitudesRef.current, resultado)) {
        setSolicitudes(resultado);
        solicitudesRef.current = resultado;
      }
      setLastUpdated(new Date());
    } catch (e) {
      console.error('Error cargando solicitudes:', e);
      // No mostrar toast - las cargas automáticas fallan silenciosamente
      // El sistema reintenta cada 3 segundos y se recupera solo
    } finally {
      if (!isBackgroundRefreshRef.current) {
        setIsLoading(false);
      }
    }
  }, [isConnected, checkConnection, toast, mapSolicitudRecord]);

  
  // Function to refresh all data (manual refresh)

  const refrescarDatos = useCallback(async () => {
    if (isLoading) return; // Prevent multiple simultaneous refreshes
    
    // This is a manual refresh, not a background refresh
    isBackgroundRefreshRef.current = false;
    
    setIsLoading(true);
    try {
      await Promise.all([cargarLugares(), cargarSolicitudes()]);
      toast({
        title: "Datos actualizados",
        description: "Los datos se han actualizado correctamente",
      });
    } catch (error) {
      console.error('Error al refrescar datos:', error);
      toast({
        title: "Error al actualizar",
        description: "No se pudieron actualizar los datos",
        variant: "destructive",
      });
    } finally {
      setIsLoading(false);
    }
  }, [cargarLugares, cargarSolicitudes, isLoading, toast]);

  useEffect(() => {
    // Initial load
    cargarLugares();
    cargarSolicitudes();

    // Modo VISOR OFFLINE: datos congelados del snapshot. Se cargan una sola vez
    // y NO se monta el polling de 3s (no hay servidor al que consultar).
    if (getVisorSnapshot()) return;
    
    // Track last successful poll time to detect sleep/wake
    let lastPollTime = Date.now();
    
    // Set up interval for background refresh
    const interval = setInterval(() => {
      const now = Date.now();
      const timeSinceLastPoll = now - lastPollTime;
      lastPollTime = now;
      
      // If more than 30 seconds passed since last poll, the PC was likely sleeping
      // In that case, do a silent full refresh instead of showing errors
      if (timeSinceLastPoll > 30000) {
        console.log('[Sistema] PC despertó de suspensión, reconectando silenciosamente...');
        isBackgroundRefreshRef.current = true;
        Promise.all([cargarLugares(), cargarSolicitudes()]).finally(() => {
          isBackgroundRefreshRef.current = false;
        });
        return;
      }
      
      isBackgroundRefreshRef.current = true;
      // Red de seguridad (cinturon + tiradores): si el realtime de 'lugares'
      // se cayera, el polling igual re-sincroniza las llaves en <=3s.
      // cargarLugares solo hace setLugares si la lista realmente cambio.
      Promise.all([cargarSolicitudes(), cargarLugares()]).finally(() => {
        isBackgroundRefreshRef.current = false;
      });
    }, 3000);
    
    // Also handle visibility change (tab becomes visible again)
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        console.log('[Sistema] Pestaña visible, refrescando datos silenciosamente...');
        isBackgroundRefreshRef.current = true;
        Promise.all([cargarLugares(), cargarSolicitudes()]).finally(() => {
          isBackgroundRefreshRef.current = false;
        });
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [cargarLugares, cargarSolicitudes]);

  // Suscripcion realtime a la coleccion 'lugares' (mismo mecanismo SSE de
  // PocketBase ya probado y funcionando en produccion para usuarios). Propaga
  // en vivo a Terminal A/B y Monitor las altas (create), ediciones (update) y
  // bajas (delete) de llaves. Antes 'lugares' no tenia ni realtime ni polling,
  // por eso una llave nueva creada en el Monitor no aparecia en las terminales.
  // Usa upsert/borrado deduplicado por id para que el "eco" del propio evento
  // no duplique filas.

  // Refs estables a cargarSolicitudes / mapSolicitudRecord para el realtime.
  // CLAVE del fix: estas funciones son useCallback cuya identidad CAMBIA
  // (cargarSolicitudes depende de isConnected). Si el useEffect de la
  // suscripcion dependiera de ellas, React desmontaria/remontaria la
  // suscripcion cada vez -> ventanas muertas donde se PIERDEN eventos SSE
  // (lo que daba "a veces 1s, a veces 2s, a veces instantaneo"). Usando refs,
  // el useEffect monta la suscripcion UNA sola vez ([]) y siempre llama a la
  // version mas reciente de las funciones.
  const cargarSolicitudesRef = useRef(cargarSolicitudes);
  const mapSolicitudRecordRef = useRef(mapSolicitudRecord);
  useEffect(() => { cargarSolicitudesRef.current = cargarSolicitudes; }, [cargarSolicitudes]);
  useEffect(() => { mapSolicitudRecordRef.current = mapSolicitudRecord; }, [mapSolicitudRecord]);

  // Suscripcion realtime a 'solicitudes' — LATENCIA INSTANTANEA (2026-11-05 v2).
  //
  // POR QUE el intento anterior no funciono: el useEffect dependia de
  // [cargarSolicitudes], que cambia de identidad al cambiar isConnected. Eso
  // re-suscribia constantemente (con unsubscribe('*') global, muy agresivo) y
  // perdia eventos: por eso la mejora era erratica. Ademas el callback solo
  // disparaba OTRO getFullList por HTTP (ida y vuelta extra a la red).
  //
  // AHORA (instantaneo + respaldo):
  //   1) La fila se pinta YA desde e.record (sin tocar la red), via
  //      mapSolicitudRecord (misma fuente de verdad que el polling):
  //        - create -> insertar al tope (dedup por id)
  //        - update -> fusionar en su fila (respetando cambios EN VUELO)
  //        - delete -> quitar la fila
  //   2) Un re-fetch DEBOUNCED (300ms) corrige por si el record viniera
  //      incompleto, sin martillar la red ante rafagas.
  //   3) El useEffect monta la suscripcion UNA sola vez ([]) usando refs.
  // El polling de 3s queda intacto como red de seguridad (cinturon+tirantes).
  useEffect(() => {
    // Modo VISOR OFFLINE: sin servidor, no hay realtime que suscribir.
    if (getVisorSnapshot()) return;

    let unsubSolicitudes: (() => void) | undefined;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    // Re-fetch de respaldo, agrupando rafagas en una sola llamada (300ms).
    const refetchDebounced = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        isBackgroundRefreshRef.current = true;
        Promise.resolve(cargarSolicitudesRef.current()).finally(() => {
          isBackgroundRefreshRef.current = false;
        });
      }, 300);
    };

    (async () => {
      try {
        unsubSolicitudes = await pb.collection('solicitudes').subscribe('*', (e: any) => {
          const rec = e?.record;
          try {
            if (rec && e.action === 'delete') {
              // Quitar la fila al instante.
              setSolicitudes(prev => {
                const next = prev.filter(s => s.id !== rec.id);
                solicitudesRef.current = next;
                return next;
              });
            } else if (rec && (e.action === 'create' || e.action === 'update')) {
              const mapped = mapSolicitudRecordRef.current(rec);
              setSolicitudes(prev => {
                const idx = prev.findIndex(s => s.id === mapped.id);
                let next: SolicitudLlave[];
                if (idx === -1) {
                  // create (o update de algo que aun no teniamos): al tope,
                  // mismo orden que el server (-created).
                  next = [mapped, ...prev];
                } else {
                  // update: fusionar respetando un cambio optimista EN VUELO
                  // (si el server todavia no refleja el estado esperado,
                  // conservamos el estado local para no "reflotar" la tarjeta).
                  const enVuelo = cambiosEnVueloRef.current[mapped.id];
                  const actual = prev[idx];
                  const fusion = (enVuelo && actual.estado === enVuelo.estado && mapped.estado !== enVuelo.estado)
                    ? actual
                    : { ...actual, ...mapped };
                  next = prev.slice();
                  next[idx] = fusion;
                }
                solicitudesRef.current = next;
                return next;
              });
            }
          } catch {
            /* si algo del record viniera raro, el refetch de respaldo corrige */
          }
          setLastUpdated(new Date());
          // Respaldo: corrige cualquier dato incompleto del evento.
          refetchDebounced();
        });
      } catch (err) {
        console.error(
          'Error suscribiendo a solicitudes (se usara el polling de respaldo de 3s):',
          err,
        );
      }
    })();

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      try {
        // Solo cancelar NUESTRA suscripcion (no unsubscribe('*') global, que
        // mataria otras suscripciones de la misma coleccion).
        if (unsubSolicitudes) unsubSolicitudes();
      } catch {
        /* noop */
      }
    };
  }, []);

  useEffect(() => {
    // Modo VISOR OFFLINE: sin servidor, no hay realtime que suscribir.
    if (getVisorSnapshot()) return;

    let unsub: (() => void) | undefined;

    (async () => {
      try {
        unsub = await pb.collection('lugares').subscribe('*', (e: any) => {
          if (e.action === 'delete') {
            setLugares(prev => prev.filter(l => l.id !== e.record.id));
            lugaresRef.current = lugaresRef.current.filter(l => l.id !== e.record.id);
          } else {
            // create | update -> upsert deduplicado por id
            const lugar = mapLugarRecord(e.record);
            setLugares(prev => upsertLugar(prev, lugar));
            lugaresRef.current = upsertLugar(lugaresRef.current, lugar);
          }
          setLastUpdated(new Date());
        });
      } catch (err) {
        console.error('Error suscribiendo a lugares (se usara el polling de respaldo de 3s):', err);
      }
    })();

    return () => {
      try {
        if (unsub) {
          unsub();
        } else {
          pb.collection('lugares').unsubscribe('*');
        }
      } catch {
        /* noop */
      }
    };
  }, []);

  const agregarSolicitud = useCallback(async (solicitud: Omit<SolicitudLlave, 'id'>) => {
    // Payload minimo garantizado (solo campos que sabemos existen en el schema
    // original de la coleccion). Los campos "extra" (departamento, nombre_empresa,
    // es_intercambio) se agregan en un segundo intento como update, para evitar
    // que un schema desactualizado en el servidor rechace el CREATE completo
    // con 400 (validation error) y perdamos la solicitud en silencio.
    const payloadBase: Record<string, unknown> = {
      lugar_nombre: solicitud.lugar.nombre,
      lugar_id: solicitud.lugar.id,
      tipo_lugar: solicitud.lugar.tipo,
      usuario_nombre: solicitud.usuario.nombre,
      usuario_celular: solicitud.usuario.celular,
      tipo_usuario: solicitud.usuario.tipo,
      estado: solicitud.estado,
      // hora_solicitud es TEXT en el schema: mandarlo como ISO string
      hora_solicitud:
        solicitud.horaSolicitud instanceof Date
          ? solicitud.horaSolicitud.toISOString()
          : (solicitud.horaSolicitud ?? new Date().toISOString()),
      hora_entrega:
        solicitud.horaEntrega instanceof Date
          ? solicitud.horaEntrega.toISOString()
          : (solicitud.horaEntrega ?? ''),
      hora_devolucion:
        solicitud.horaDevolucion instanceof Date
          ? solicitud.horaDevolucion.toISOString()
          : (solicitud.horaDevolucion ?? ''),
      entregado_por: solicitud.entregadoPor ?? '',
      recibido_por: solicitud.recibidoPor ?? '',
      turno: solicitud.turno ?? '',
      terminal: solicitud.terminal,
    };
    const camposExtra: Record<string, unknown> = {
      departamento: (solicitud.usuario as any).departamento ?? '',
      nombre_empresa: (solicitud.usuario as any).nombreEmpresa ?? '',
      es_intercambio: solicitud.esIntercambio ?? false,
    };

    try {
      // Intento 1: crear con TODOS los campos (rapido si el schema esta al dia).
      const record = await pb.collection('solicitudes').create({
        ...payloadBase,
        ...camposExtra,
      });
      const nueva: SolicitudLlave = { ...solicitud, id: record.id };
      creadosRecientesRef.current[nueva.id] = Date.now() + 10000; // reciente: no la borra un fetch incompleto
      setSolicitudes(prev => [nueva, ...prev]);
      solicitudesRef.current = [nueva, ...solicitudesRef.current];
      return nueva;
    } catch (e: any) {
      // Si el server rechaza por schema (400) reintentamos con payload minimo.
      const status = e?.status;
      registrarError('agregarSolicitud.intento1', e);
      if (status === 400) {
        try {
          const record = await pb.collection('solicitudes').create(payloadBase);
          // Intento a posteriori guardar los extras (best-effort).
          try {
            await pb.collection('solicitudes').update(record.id, camposExtra);
          } catch (eExtra) {
            registrarError('agregarSolicitud.updateExtras', eExtra);
          }
          const nueva: SolicitudLlave = { ...solicitud, id: record.id };
          creadosRecientesRef.current[nueva.id] = Date.now() + 10000;
          setSolicitudes(prev => [nueva, ...prev]);
          solicitudesRef.current = [nueva, ...solicitudesRef.current];
          toast({
            title: 'Solicitud registrada (modo compatibilidad)',
            description:
              'El servidor tiene un schema viejo. Se guardaron los datos basicos; actualice el schema para incluir todos los campos.',
          });
          return nueva;
        } catch (e2) {
          registrarError('agregarSolicitud.intento2', e2);
        }
      }
      // Fallo definitivo: avisar al usuario. Antes fallaba silencioso y el
      // pedido nunca aparecia en el Monitor.
      toast({
        title: 'No se pudo registrar la solicitud',
        description:
          'La terminal no pudo guardar el pedido en el servidor. Avise a un vigilante. Detalles en Diagnostico (Ctrl+Shift+D).',
        variant: 'destructive',
        duration: 10000,
      });
      return undefined;
    }
  }, [toast]);

  const agregarSolicitudes = useCallback(async (
    lugaresSeleccionados: Lugar[],
    usuario: { nombre: string; celular: string; tipo: string; departamento?: string; nombreEmpresa?: string }
  ) => {
    for (const lugar of lugaresSeleccionados) {
      await agregarSolicitud({
        lugar,
        lugarId: lugar.id,
        usuario: { ...usuario, tipo: usuario.tipo as any },
        terminal: 'Terminal Usuario',
        horaSolicitud: new Date(),
        estado: 'pendiente',
        esIntercambio: false,
      });
    }
  }, [agregarSolicitud]);

  const actualizarSolicitud = useCallback(async (id: string, datos: Partial<SolicitudLlave>) => {
    try {
      const update: any = {};
      if (datos.estado !== undefined) update.estado = datos.estado;
      // Fix 2026-08-28: guardar SIEMPRE como ISO string. El campo es TEXT en
      // PocketBase; si se manda un objeto Date crudo, se serializa en un formato
      // ambiguo/local y al releerlo aparecia un desfase de zona horaria (ej. el
      // contador mostraba "5 horas" tras un F5 luego de un intercambio).
      if (datos.horaEntrega !== undefined)
        update.hora_entrega = datos.horaEntrega instanceof Date ? datos.horaEntrega.toISOString() : datos.horaEntrega;
      if (datos.horaDevolucion !== undefined)
        update.hora_devolucion = datos.horaDevolucion instanceof Date ? datos.horaDevolucion.toISOString() : datos.horaDevolucion;
      if (datos.entregadoPor !== undefined) update.entregado_por = datos.entregadoPor;
      if (datos.recibidoPor !== undefined) update.recibido_por = datos.recibidoPor;
      if (datos.turno !== undefined) update.turno = datos.turno;
      if ((datos as any).notas !== undefined) update.notas = (datos as any).notas;
      if (datos.esIntercambio !== undefined) update.es_intercambio = datos.esIntercambio;
      if (datos.usuarioAnterior !== undefined) {
        update.usuario_anterior_nombre = datos.usuarioAnterior.nombre;
        update.usuario_anterior_celular = datos.usuarioAnterior.celular;
        update.usuario_anterior_tipo = datos.usuarioAnterior.tipo;
        update.usuario_anterior_departamento = datos.usuarioAnterior.departamento || '';
        update.usuario_anterior_empresa = datos.usuarioAnterior.nombreEmpresa || '';
      }
      if (datos.usuario !== undefined) {
        update.usuario_nombre = datos.usuario.nombre;
        update.usuario_celular = datos.usuario.celular;
        update.tipo_usuario = datos.usuario.tipo;
        update.departamento = (datos.usuario as any).departamento || '';
        update.nombre_empresa = (datos.usuario as any).nombreEmpresa || '';
      }
      // Fix 2026-09-26 (lag de clicks en Monitor): ACTUALIZACION OPTIMISTA.
      // ANTES: primero se hacia `await pb...update()` (1-2s en la red local del
      // Monitor) y RECIEN despues se actualizaba el estado local, por lo que la
      // tarjeta no se movia hasta que respondia el servidor. El vigilante veia
      // que "no pasaba nada", volvia a clickear, y para cuando llegaba la
      // respuesta la lista ya se habia reordenado -> el 2do click caia sobre
      // OTRA llave y la marcaba por error.
      // AHORA: movemos la tarjeta de inmediato (estado local primero) y luego
      // confirmamos con el servidor. Si el servidor falla, revertimos (rollback)
      // al estado previo y avisamos. Guardamos el snapshot previo para el rollback.
      let snapshotPrevio: SolicitudLlave[] | null = null;
      setSolicitudes(prev => {
        snapshotPrevio = prev;
        return prev.map(s => s.id === id ? { ...s, ...datos } : s);
      });
      // Fix 2026-10-03 (reflote por polling): si este cambio mueve el ESTADO de la
      // solicitud (entregar/devolver/intercambiar), lo registramos como "en vuelo"
      // para que el poll de 3s NO la refloten mientras el servidor termina de
      // escribir. Ver cargarSolicitudes y cambiosEnVueloRef. Solo aplica a cambios
      // de estado (los de notas no reordenan la lista, no hace falta protegerlos).
      if (datos.estado !== undefined) {
        cambiosEnVueloRef.current[id] = {
          estado: datos.estado as string,
          expiraEn: Date.now() + EN_VUELO_TTL_MS,
        };
      }
      try {
        await pb.collection('solicitudes').update(id, update);
      } catch (eServidor) {
        // Rollback: restaurar el estado que habia antes del cambio optimista y
        // soltar la proteccion en vuelo (el cambio no se guardo, no hay que
        // protegerlo). Asi el proximo poll vuelve a mostrar el estado real.
        delete cambiosEnVueloRef.current[id];
        if (snapshotPrevio) setSolicitudes(snapshotPrevio);
        console.error('Error actualizando solicitud (rollback aplicado):', eServidor);
        toast({
          title: 'No se pudo guardar el cambio',
          description: 'Revise la conexion con el servidor e intente de nuevo.',
          variant: 'destructive',
        });
      }
    } catch (e) {
      console.error('Error actualizando solicitud:', e);
    }
  }, [toast]);

  const eliminarSolicitud = useCallback(async (id: string) => {
    // Marcar como eliminado reciente ANTES de tocar el server: asi, si un
    // poll/refetch en vuelo trae todavia esta fila (getFullList incompleto o
    // atrasado), el merge de cargarSolicitudes NO la va a reflotar. TTL 12s.
    eliminadosRecientesRef.current[id] = Date.now() + 12000;
    // Por las dudas, que no sobreviva por "creado reciente".
    delete creadosRecientesRef.current[id];
    // Quitar del estado y del espejo al instante (UI responde ya).
    setSolicitudes(prev => prev.filter(s => s.id !== id));
    solicitudesRef.current = solicitudesRef.current.filter(s => s.id !== id);
    try {
      await pb.collection('solicitudes').delete(id);
    } catch (e) {
      console.error('Error eliminando solicitud:', e);
    }
  }, []);

  const crearUndo = (solicitudId: string, tipo: 'entrega' | 'devolucion', vigilante: string): AccionUndo => {
    const now = new Date();
    const undoAction: AccionUndo = {
      id: `undo-${Date.now()}`,
      solicitudId, tipo, vigilante, timestamp: now,
      expiresAt: new Date(now.getTime() + UNDO_TIMEOUT_MS),
    };
    setAccionesUndo(prev => [...prev, undoAction]);
    setTimeout(() => setAccionesUndo(prev => prev.filter(a => a.id !== undoAction.id)), UNDO_TIMEOUT_MS);
    return undoAction;
  };

  const entregarLlave = useCallback(async (solicitudId: string, vigilante: string) => {
    await actualizarSolicitud(solicitudId, { estado: 'entregada', horaEntrega: new Date(), entregadoPor: vigilante });
    return crearUndo(solicitudId, 'entrega', vigilante);
  }, [actualizarSolicitud]);

  const devolverLlave = useCallback(async (solicitudId: string, vigilante: string) => {
    // Verificar si existe un undo activo para esta solicitud
    const undoExistente = accionesUndoRef.current.find(a => a.solicitudId === solicitudId);
    
    // Si existe un undo activo de entrega, eliminarlo (la devolución es la acción final)
    if (undoExistente) {
      setAccionesUndo(prev => prev.filter(a => a.solicitudId !== solicitudId));
    }
    
    await actualizarSolicitud(solicitudId, { estado: 'devuelta', horaDevolucion: new Date(), recibidoPor: vigilante });
    
    // NO crear nuevo undo para devoluciones - la devolución es la acción final
    return undefined;
  }, [actualizarSolicitud]);

  const intercambiarLlave = useCallback(async (
    solicitudId: string,
    vigilante: string,
    nuevoUsuario: { nombre: string; celular: string; tipo: string }
  ) => {
    // Get the current solicitud to save the previous user info
    const solicitud = solicitudes.find(s => s.id === solicitudId);
    if (!solicitud) return;

    // Create update with exchange information
    const update: Partial<SolicitudLlave> = {
      usuario: { ...nuevoUsuario, tipo: nuevoUsuario.tipo as any },
      horaEntrega: new Date(),
      entregadoPor: vigilante,
      estado: 'entregada',
      esIntercambio: true,
      usuarioAnterior: {
        nombre: solicitud.usuario.nombre,
        celular: solicitud.usuario.celular,
        tipo: solicitud.usuario.tipo,
        departamento: solicitud.usuario.departamento,
        nombreEmpresa: solicitud.usuario.nombreEmpresa
      }
    };

    // Update the solicitud with exchange info
    await actualizarSolicitud(solicitudId, update);

    // Also update in PocketBase
    try {
      await pb.collection('solicitudes').update(solicitudId, {
        es_intercambio: true,
        usuario_anterior_nombre: solicitud.usuario.nombre,
        usuario_anterior_celular: solicitud.usuario.celular,
        usuario_anterior_tipo: solicitud.usuario.tipo,
        usuario_anterior_departamento: solicitud.usuario.departamento || '',
        usuario_anterior_empresa: solicitud.usuario.nombreEmpresa || ''
      });
    } catch (e) {
      console.error('Error updating exchange info in PocketBase:', e);
    }
  }, [solicitudes, actualizarSolicitud]);

  const intercambiarPorLugar = useCallback((
    lugarId: string,
    nuevoUsuario: { nombre: string; celular: string; tipo: string; departamento?: string; nombreEmpresa?: string }
  ): boolean => {
    const solicitud = solicitudes.find(s => s.lugar?.id === lugarId && s.estado === 'entregada');
    if (!solicitud) return false;
    
    // Guardar todos los datos del usuario anterior (quien tenía la llave)
    const update: Partial<SolicitudLlave> = {
      usuario: { ...nuevoUsuario, tipo: nuevoUsuario.tipo as any },
      horaEntrega: new Date(),
      entregadoPor: solicitud.usuario.nombre, // Siempre usar el nombre del usuario anterior
      estado: 'entregada',
      esIntercambio: true,
      usuarioAnterior: {
        nombre: solicitud.usuario.nombre,
        celular: solicitud.usuario.celular,
        tipo: solicitud.usuario.tipo,
        departamento: solicitud.usuario.departamento,
        nombreEmpresa: solicitud.usuario.nombreEmpresa
      }
    };
    
    actualizarSolicitud(solicitud.id, update);
    
    // Actualizar en PocketBase con todos los datos del usuario anterior
    try {
      pb.collection('solicitudes').update(solicitud.id, {
        es_intercambio: true,
        usuario_anterior_nombre: solicitud.usuario.nombre,
        usuario_anterior_celular: solicitud.usuario.celular,
        usuario_anterior_tipo: solicitud.usuario.tipo,
        usuario_anterior_departamento: solicitud.usuario.departamento || '',
        usuario_anterior_empresa: solicitud.usuario.nombreEmpresa || '',
        entregado_por: solicitud.usuario.nombre,
        usuario_nombre: nuevoUsuario.nombre,
        usuario_celular: nuevoUsuario.celular,
        tipo_usuario: nuevoUsuario.tipo,
        departamento: nuevoUsuario.departamento || '',
        nombre_empresa: nuevoUsuario.nombreEmpresa || '',
        // Fix 2026-08-28: guardar como ISO string (campo TEXT en PocketBase).
        hora_entrega: new Date().toISOString(),
      });
    } catch (e) {
      console.error('Error updating exchange info in PocketBase:', e);
    }
    
    return true;
  }, [solicitudes, actualizarSolicitud]);

  const deshacerAccion = useCallback((undoId: string): boolean => {
    const accion = accionesUndoRef.current.find(a => a.id === undoId);
    if (!accion) return false;
    if (new Date() > accion.expiresAt) {
      setAccionesUndo(prev => prev.filter(a => a.id !== undoId));
      return false;
    }
    const revertido: Partial<SolicitudLlave> = accion.tipo === 'entrega'
      ? { estado: 'pendiente', horaEntrega: undefined, entregadoPor: undefined }
      : { estado: 'entregada', horaDevolucion: undefined, recibidoPor: undefined };
    actualizarSolicitud(accion.solicitudId, revertido);
    setAccionesUndo(prev => prev.filter(a => a.id !== undoId));
    return true;
  }, [actualizarSolicitud]);

  const getUndoParaSolicitud = useCallback((solicitudId: string) => {
    return accionesUndo.find(a => a.solicitudId === solicitudId && new Date() < a.expiresAt);
  }, [accionesUndo]);

  const agregarLlave = useCallback(async (lugar: Omit<Lugar, 'id'>) => {
    try {
      const record = await pb.collection('lugares').create({
        nombre: lugar.nombre,
        tipo: lugar.tipo,
        edificio: lugar.edificio,
        tablero: lugar.tablero ?? 'Tablero Principal',
        zona: lugar.ubicacion.zona,
        fila: lugar.ubicacion.fila ?? '',
        columna: lugar.ubicacion.columna ?? '',
        disponible: true,
        es_hibrido: lugar.esHibrido ?? false,
      });
      // Alta optimista para que el Monitor que ejecuta la accion vea la llave
      // al instante. El upsert por id evita duplicar cuando llegue el eco del
      // evento realtime 'create'.
      const nuevaLlave: Lugar = mapLugarRecord(record);
      setLugares(prev => upsertLugar(prev, nuevaLlave));
      lugaresRef.current = upsertLugar(lugaresRef.current, nuevaLlave);
    } catch (e) {
      console.error('Error agregando llave a PocketBase:', e);
      throw e;
    }
  }, []);

  const quitarLlave = useCallback(async (lugarId: string) => {
    try {
      await pb.collection('lugares').delete(lugarId);
    } catch (e) {
      console.error('Error eliminando lugar de PocketBase:', e);
    }
    setLugares(prev => prev.filter(l => l.id !== lugarId));
    lugaresRef.current = lugaresRef.current.filter(l => l.id !== lugarId);
  }, []);

  const modificarLlave = useCallback(async (lugarId: string, datos: Partial<Lugar>) => {
    try {
      const update: any = {};
      if (datos.nombre !== undefined) update.nombre = datos.nombre;
      if (datos.tipo !== undefined) update.tipo = datos.tipo;
      if (datos.edificio !== undefined) update.edificio = datos.edificio;
      if (datos.tablero !== undefined) update.tablero = datos.tablero;
      if (datos.esHibrido !== undefined) update.es_hibrido = datos.esHibrido;
      if (datos.ubicacion !== undefined) {
        update.zona = datos.ubicacion.zona;
        update.fila = datos.ubicacion.fila ?? '';
        update.columna = datos.ubicacion.columna ?? '';
      }
      await pb.collection('lugares').update(lugarId, update);
      setLugares(prev => prev.map(l => l.id === lugarId ? { ...l, ...datos } : l));
      lugaresRef.current = lugaresRef.current.map(l => l.id === lugarId ? { ...l, ...datos } : l);
    } catch (e) {
      console.error('Error modificando llave:', e);
      throw e;
    }
  }, []);

  const actualizarNotas = useCallback((solicitudId: string, notas: string) => {
    notasPendientesRef.current[solicitudId] = notas;
    setSolicitudes(prev => prev.map(s => s.id === solicitudId ? { ...s, notas } : s));
    pb.collection('solicitudes').update(solicitudId, { notas }).then(() => {
      delete notasPendientesRef.current[solicitudId];
    }).catch(console.error);
  }, []);

  const lugaresDisponibles = lugares.filter(l => l.disponible);
  const solicitudesPendientes = solicitudes.filter(s => s.estado === 'pendiente');
  const solicitudesEntregadas = solicitudes.filter(s => s.estado === 'entregada');
  const solicitudesDevueltas = solicitudes.filter(s => s.estado === 'devuelta');

  return (
    <SolicitudesContext.Provider value={{
      solicitudes, lugares, lugaresDisponibles,
      solicitudesPendientes, solicitudesEntregadas, solicitudesDevueltas,
      accionesUndo, isLoading, isConnected, lastUpdated,
      agregarSolicitud, agregarSolicitudes, actualizarSolicitud,
      eliminarSolicitud, cargarSolicitudes, cargarLugares, refrescarDatos,
      entregarLlave, devolverLlave, intercambiarLlave, intercambiarPorLugar, 
      deshacerAccion, getUndoParaSolicitud, agregarLlave, quitarLlave, modificarLlave, actualizarNotas,
    }}>
      {children}
    </SolicitudesContext.Provider>
  );
}

export function useSolicitudes() {
  const context = useContext(SolicitudesContext);
  if (!context) throw new Error('useSolicitudes debe usarse dentro de SolicitudesProvider');
  return context;
}

export { useSolicitudes as useSolicitudesContext };