import { logger } from "./logger.js";
import { analyzeRadarNowcast, type NowcastResult } from "./radar-analysis.js";
import {
	fetchRainViewerRadar,
	getCachedWeatherState,
} from "./weather-collector.js";

/**
 * Serviço de nowcast (Camada A determinística) com cache em memória.
 *
 * Reaproveita o radar já sincronizado no WeatherState (frames past do
 * RainViewer) para evitar refetch do JSON; calcula a análise de núcleos
 * e movimento apenas quando o cache expira (TTL 5 min).
 */

const TTL_MS = 5 * 60_000;

/**
 * Grid 4x4 de tiles z=7 (44-47 × 72-75) centrado em Ipiranga.
 *
 * Ipiranga fica na borda OESTE do tile 46/73 — um tile único não enxerga
 * núcleos vindo de oeste/norte (caso real 2026-08-09: núcleo de 53 dBZ no
 * tile 45/73 invisível para o nowcast). O grid 4x4 cobre lon -53.4..-47.8
 * e lat -22..-29: captura células vindo de qualquer quadrante.
 *
 * gridSize=4 (potência de 2) é obrigatório para a conversão px→lat/lon do
 * normalizeRegion/pixelToLatLon (parent z=5). Grid 3x3 quebraria a conta.
 */
export const REGION_GRID = {
	z: 7,
	xMin: 44,
	yMin: 72,
	xMax: 47,
	yMax: 75,
} as const;

/**
 * Resolução da análise (10/09/2026): tiles de 512px SEM suavização.
 * 4x pixels = centroide/ETA mais estáveis; tile cru = cor pura da paleta
 * (dBZ exato, sem borda borrada inflando núcleo). O mapa do site continua
 * 256 suavizado (visual) — só a DETECÇÃO usa 512.
 */
export const ANALYSIS_TILE_PX = 512;
export const ANALYSIS_SMOOTH = false;

/**
 * Alvo do nowcast: Ipiranga/PR. Valor histórico do projeto (hardcoded em
 * llm-formatter, nowcast-vlm e frontend) centralizado aqui. Nota: pode
 * estar ~50km ao norte do centro oficial do município (-25.478, -50.583)
 * — verificar com o Dave antes de corrigir (afeta ETA/veredictos).
 */
export const TARGET_IPIRANGA = { lat: -25.0244, lon: -50.5847 } as const;

let cached: { result: NowcastResult; at: number; frameKey: string } | null = null;

/** Janela de 6 frames (~50 min) para capturar evolução de área, dBZ e rumo estável. */
export const NOWCAST_FRAME_COUNT = 6;

/** Chave do lote de frames analisados (path é único por frame do RainViewer). */
function frameKeyOf(frames: { path: string }[]): string {
	return frames.slice(-NOWCAST_FRAME_COUNT).map((f) => f.path).join("|");
}

export async function getRadarNowcast(): Promise<NowcastResult> {
	if (cached && Date.now() - cached.at < TTL_MS) {
		return cached.result;
	}

	try {
		// 1. usa o radar do estado (já sincronizado), senão busca direto
		let radar = getCachedWeatherState()?.radar ?? null;
		if (!radar || radar.radar.past.length === 0) {
			logger.info("Nowcast: estado sem radar, buscando do RainViewer");
			radar = await fetchRainViewerRadar();
		}

		// 1b. MESMOS FRAMES que a última análise (04/10/2026): o ciclo de 10 min
		// às vezes pisa duas vezes no mesmo lote de frames (dois gatilhos, retry
		// do vigia, instância quente). Reanalisar tiles custa CPU para o MESMO
		// resultado — se o frame mais novo não mudou, reusamos o nowcast anterior.
		const key = frameKeyOf(radar.radar.past);
		if (cached && cached.frameKey === key) {
			cached.at = Date.now();
			logger.info("Nowcast: frames inalterados desde a última análise, reusando", {
				cols: cached.result.frames[cached.result.frames.length - 1]?.cells.length ?? 0,
			});
			return cached.result;
		}

		// 2. analisa os 6 frames mais recentes do grid 4x4 da região (~50 min),
		//    avaliando TODOS os núcleos fortes contra Ipiranga.
		//    Tiles 512px sem suavização (ANALYSIS_*): 4x pixels + cor pura.
		//    O radar_frame_cache no Turso faz hit em 5 dos 6 frames a cada ciclo.
		const result = await analyzeRadarNowcast(
			radar.host,
			radar.radar.past,
			REGION_GRID,
			NOWCAST_FRAME_COUNT,
			TARGET_IPIRANGA,
			ANALYSIS_TILE_PX,
			ANALYSIS_SMOOTH,
		);

		cached = { result, at: Date.now(), frameKey: key };
		logger.info("Nowcast calculado", {
			frames: result.frames.length,
			maxDbz: result.currentMaxDbz,
			cells: result.frames[result.frames.length - 1]?.cells.length ?? 0,
			threats: result.threats.length,
			movement: result.movement
				? `${result.movement.directionDeg}° ${result.movement.speedKmh}km/h`
				: null,
		});
		return result;
	} catch (err) {
		logger.warn("Nowcast failed", { error: String(err) });
		return {
			analyzedAt: Date.now(),
			frames: [],
			movement: null,
			currentMaxDbz: -100,
			currentDominant: "none",
			nearestCell: null,
			threats: [],
			error: err instanceof Error ? err.message : String(err),
		};
	}
}


