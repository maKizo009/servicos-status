import { PNG } from "pngjs";
import type {
	GlmLightningAnalysis,
	GoesSatelliteAnalysis,
} from "./convective-indices.js";
import { logger } from "./logger.js";

/**
 * Satélite GOES-19 Clean IR (Banda 13, 10,3 µm) e Raios GOES-19 GLM
 * via tiles públicos SSEC RealEarth (UW-Madison).
 *
 * Por que RealEarth em vez do ArcGIS da NOAA:
 *  - O ImageServer ABI13_Last_24hr da NOAA fica congelado/defasado por horas
 *    e falha com frequência em exportImage;
 *  - O RealEarth serve GOES-19 ABI Banda 13 e GLM Group Density em tiles XYZ
 *    padrão (maxzoom=7), com atualização a cada ~10 min (IR) / ~5 min (GLM) e
 *    CORS liberado (`*`), funcionando tanto no mapa do cliente quanto na
 *    decodificação leve em `pngjs` no backend.
 */

const REALEARTH_BASE = "https://realearth.ssec.wisc.edu/api";
export const GOES_IR_PRODUCT = "G19-ABI-FD-BAND13";
export const GLM_LIGHTNING_PRODUCT = "glmgroupdensity";
const TILE_ZOOM = 7;
const IPIRANGA = { lat: -25.0244, lon: -50.5847 } as const;

/** Converte timestamp do RealEarth ("YYYYMMDD.HHMMSS" UTC) para epoch ms. */
export function parseRealEarthTime(raw: string): number | null {
	const m = raw.match(/^(\d{4})(\d{2})(\d{2})\.(\d{2})(\d{2})(\d{2})$/);
	if (!m) return null;
	const [, y, mo, d, h, mi, s] = m;
	return Date.UTC(
		Number(y),
		Number(mo) - 1,
		Number(d),
		Number(h),
		Number(mi),
		Number(s),
	);
}

/** Converte lat/lon para coordenada de tile Web Mercator + pixel interno (0–255). */
export function latLonToTilePx(
	lat: number,
	lon: number,
	z = TILE_ZOOM,
): { x: number; y: number; px: number; py: number } {
	const n = 2 ** z;
	const xf = ((lon + 180) / 360) * n;
	const latRad = (lat * Math.PI) / 180;
	const yf =
		((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
	const x = Math.floor(xf);
	const y = Math.floor(yf);
	return {
		x,
		y,
		px: Math.min(255, Math.max(0, Math.floor((xf - x) * 256))),
		py: Math.min(255, Math.max(0, Math.floor((yf - y) * 256))),
	};
}

/**
 * Escolhe o frame anterior mais próximo do espaçamento alvo (`targetGapMin`),
 * respeitando a faixa `[minGapMin, maxGapMin]`. Pura (testável).
 */
export function escolherFrameAnterior(
	frames: Array<{ key: string; time: number }>,
	targetGapMin = 20,
	minGapMin = 10,
	maxGapMin = 40,
): { key: string; time: number } | null {
	if (frames.length < 2) return null;
	const latest = frames[frames.length - 1];
	let melhor: { key: string; time: number } | null = null;
	let melhorErro = Number.POSITIVE_INFINITY;
	for (let i = frames.length - 2; i >= 0; i--) {
		const gapMin = (latest.time - frames[i].time) / 60_000;
		if (gapMin < minGapMin || gapMin > maxGapMin) continue;
		const erro = Math.abs(gapMin - targetGapMin);
		if (erro < melhorErro) {
			melhorErro = erro;
			melhor = frames[i];
		}
	}
	return melhor;
}

/**
 * Amostra a luminância (0–255) dos 10% pixels mais frios (mais brilhantes no
 * Clean IR Banda 13) dentro de uma janela quadrada de raio `radiusPx` em torno
 * de `(cx, cy)`. Mais brilhante = topo mais frio = corrente ascendente mais forte.
 */
export function amostrarTopoIr(
	png: { data: Buffer; width: number; height: number },
	cx: number,
	cy: number,
	radiusPx = 14,
): number | null {
	const vals: number[] = [];
	const x0 = Math.max(0, cx - radiusPx);
	const x1 = Math.min(png.width - 1, cx + radiusPx);
	const y0 = Math.max(0, cy - radiusPx);
	const y1 = Math.min(png.height - 1, cy + radiusPx);
	for (let y = y0; y <= y1; y++) {
		for (let x = x0; x <= x1; x++) {
			const idx = (y * png.width + x) * 4;
			const a = png.data[idx + 3];
			if (a < 40) continue;
			// Clean IR RealEarth é escala de cinza linear (R≈G≈B)
			const lum = Math.round(
				0.299 * png.data[idx] +
					0.587 * png.data[idx + 1] +
					0.114 * png.data[idx + 2],
			);
			vals.push(lum);
		}
	}
	if (vals.length === 0) return null;
	vals.sort((a, b) => a - b);
	// Média dos 10% pixels mais brilhantes (topo convectivo mais frio)
	const start = Math.floor(vals.length * 0.9);
	let sum = 0;
	let count = 0;
	for (let i = start; i < vals.length; i++) {
		sum += vals[i];
		count++;
	}
	return count > 0 ? Math.round((sum / count) * 10) / 10 : null;
}

/**
 * Converte luminância Clean IR (0–255) em estimativa aproximada de temperatura
 * de brilho (°C): escala padrão ABI B13 (~+40 °C em 0 até −90 °C em 255).
 */
export function luminanciaParaTempC(lum: number): number {
	return Math.round((40 - (lum / 255) * 130) * 10) / 10;
}

/** Classifica tendência de topo IR a partir de Δluminância (+ = esfriando). */
export function classificarTendenciaTopoIr(
	deltaLuminancia: number | null,
): "esfriando" | "estavel" | "aquecendo" | null {
	if (deltaLuminancia == null || !Number.isFinite(deltaLuminancia)) return null;
	// ±8 níveis de cinza ≈ ±4 °C de variação real no topo convectivo em ~20 min
	if (deltaLuminancia >= 8) return "esfriando";
	if (deltaLuminancia <= -8) return "aquecendo";
	return "estavel";
}

/**
 * Analisa densidade de grupos GLM em um tile PNG (transparente = sem raios;
 * amarelo→laranja→vermelho/branco = densidade crescente).
 */
export function contarAtividadeGlm(
	png: { data: Buffer; width: number; height: number },
	bounds?: { x0: number; y0: number; x1: number; y1: number },
): { pixels: number; intensidade: number } {
	const x0 = bounds ? Math.max(0, bounds.x0) : 0;
	const y0 = bounds ? Math.max(0, bounds.y0) : 0;
	const x1 = bounds ? Math.min(png.width - 1, bounds.x1) : png.width - 1;
	const y1 = bounds ? Math.min(png.height - 1, bounds.y1) : png.height - 1;
	let pixels = 0;
	let intensidade = 0;
	for (let y = y0; y <= y1; y++) {
		for (let x = x0; x <= x1; x++) {
			const idx = (y * png.width + x) * 4;
			const a = png.data[idx + 3];
			if (a <= 20) continue;
			const r = png.data[idx];
			const g = png.data[idx + 1];
			const b = png.data[idx + 2];
			pixels++;
			// Na rampa do GLM (amarelo 255,255,0 → laranja 255,140,0 → vermelho 255,0,0),
			// quanto menor o verde com vermelho alto, maior a densidade de descargas.
			const peso =
				r >= 200 ? 1 + ((255 - g) / 255) * 2 + (b / 255) * 0.5 : 1;
			intensidade += peso;
		}
	}
	return { pixels, intensidade: Math.round(intensidade) };
}

/** Classifica tendência de raios GLM (lightning jump vs. queda). Pura (testável). */
export function classificarTendenciaRaios(
	pixelsAgora: number,
	pixelsAntes: number,
	intensidadeAgora: number,
	intensidadeAntes: number,
): {
	tendenciaRaios: "saltando" | "estavel" | "caindo" | "sem_raios";
	variacaoPct: number | null;
} {
	if (pixelsAgora === 0 && pixelsAntes === 0) {
		return { tendenciaRaios: "sem_raios", variacaoPct: 0 };
	}
	if (pixelsAntes < 20 && pixelsAgora >= 40) {
		return { tendenciaRaios: "saltando", variacaoPct: 100 };
	}
	if (pixelsAgora < 15 && pixelsAntes >= 40) {
		return { tendenciaRaios: "caindo", variacaoPct: -100 };
	}
	const base = Math.max(1, intensidadeAntes);
	const variacaoPct = Math.round(((intensidadeAgora - intensidadeAntes) / base) * 100);
	if (variacaoPct >= 25 && pixelsAgora >= 30) {
		return { tendenciaRaios: "saltando", variacaoPct };
	}
	if (variacaoPct <= -25 && pixelsAntes >= 30) {
		return { tendenciaRaios: "caindo", variacaoPct };
	}
	return { tendenciaRaios: "estavel", variacaoPct };
}

async function fetchRealEarthTimes(
	product: string,
): Promise<Array<{ key: string; time: number }>> {
	const res = await fetch(`${REALEARTH_BASE}/times?products=${product}`, {
		signal: AbortSignal.timeout(5_000),
		headers: {
			"User-Agent": "ServicosIpirangaStatus/1.0 (+https://servicos-status.vercel.app)",
		},
	});
	if (!res.ok) throw new Error(`RealEarth times HTTP ${res.status}`);
	const json = (await res.json()) as Record<string, string[] | undefined>;
	const rawList = json[product] ?? [];
	const parsed: Array<{ key: string; time: number }> = [];
	for (const key of rawList) {
		const time = parseRealEarthTime(key);
		if (time != null) parsed.push({ key, time });
	}
	parsed.sort((a, b) => a.time - b.time);
	return parsed;
}

/** Monta URL de tile XYZ do RealEarth no formato oficial (`PRODUCT_YYYYMMDD_HHMMSS`). */
export function realEarthTileUrl(
	product: string,
	frameKey: string,
	x: number,
	y: number,
	z = TILE_ZOOM,
): string {
	const safeKey = frameKey.replace(/\./g, "_");
	return `${REALEARTH_BASE}/image?products=${encodeURIComponent(`${product}_${safeKey}`)}&x=${x}&y=${y}&z=${z}`;
}

async function fetchRealEarthPng(
	product: string,
	frameKey: string,
	x: number,
	y: number,
	z = TILE_ZOOM,
): Promise<{ data: Buffer; width: number; height: number }> {
	const url = realEarthTileUrl(product, frameKey, x, y, z);
	const res = await fetch(url, {
		signal: AbortSignal.timeout(6_000),
		headers: {
			"User-Agent": "ServicosIpirangaStatus/1.0 (+https://servicos-status.vercel.app)",
		},
	});
	if (!res.ok) throw new Error(`RealEarth tile HTTP ${res.status}`);
	const buf = Buffer.from(await res.arrayBuffer());
	const png = PNG.sync.read(buf);
	return { data: png.data, width: png.width, height: png.height };
}

const goesMemo = new Map<string, GoesSatelliteAnalysis>();
const glmMemo = new Map<string, GlmLightningAnalysis>();

/**
 * Busca a tendência de temperatura de topo no satélite GOES-19 Banda 13 (Clean IR)
 * sobre a coordenada do núcleo principal (ou sobre Ipiranga se não houver núcleo).
 */
export async function fetchGoesCloudTopTrend(
	alvo?: { lat: number; lon: number } | null,
): Promise<GoesSatelliteAnalysis> {
	const target = alvo ?? IPIRANGA;
	try {
		const frames = await fetchRealEarthTimes(GOES_IR_PRODUCT);
		if (frames.length === 0) {
			throw new Error("Sem quadros GOES-19 disponíveis");
		}
		const latest = frames[frames.length - 1];
		const prev = escolherFrameAnterior(frames, 20, 10, 40);
		const pos = latLonToTilePx(target.lat, target.lon, TILE_ZOOM);
		const memoKey = `${latest.key}|${prev?.key ?? ""}|${pos.x}/${pos.y}/${pos.px}/${pos.py}`;
		const hit = goesMemo.get(memoKey);
		if (hit) return hit;

		const [pngAtual, pngAnterior] = await Promise.all([
			fetchRealEarthPng(GOES_IR_PRODUCT, latest.key, pos.x, pos.y, TILE_ZOOM),
			prev
				? fetchRealEarthPng(GOES_IR_PRODUCT, prev.key, pos.x, pos.y, TILE_ZOOM).catch(
						() => null,
					)
				: Promise.resolve(null),
		]);

		const lumAtual = amostrarTopoIr(pngAtual, pos.px, pos.py, 14);
		const lumAnterior = pngAnterior
			? amostrarTopoIr(pngAnterior, pos.px, pos.py, 14)
			: null;
		const deltaLuminancia =
			lumAtual != null && lumAnterior != null
				? Math.round((lumAtual - lumAnterior) * 10) / 10
				: null;
		const tempTopoEstimadaC =
			lumAtual != null ? luminanciaParaTempC(lumAtual) : null;
		const tempAnteriorC =
			lumAnterior != null ? luminanciaParaTempC(lumAnterior) : null;
		const deltaTempTopoC =
			tempTopoEstimadaC != null && tempAnteriorC != null
				? Math.round((tempTopoEstimadaC - tempAnteriorC) * 10) / 10
				: null;

		const out: GoesSatelliteAnalysis = {
			ok: true,
			fonte: "NOAA GOES-19 ABI B13 (RealEarth/SSEC)",
			frameKey: latest.key,
			frameTime: latest.time,
			previousFrameTime: prev?.time ?? null,
			luminanciaAtual: lumAtual,
			luminanciaAnterior: lumAnterior,
			deltaLuminancia,
			tempTopoEstimadaC,
			deltaTempTopoC,
			tendenciaTopo: classificarTendenciaTopoIr(deltaLuminancia),
			alvoLat: target.lat,
			alvoLon: target.lon,
			erro: null,
		};
		if (goesMemo.size > 16) goesMemo.clear();
		goesMemo.set(memoKey, out);
		return out;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.warn("GOES-19 IR trend falhou (auxiliar)", { error: msg });
		return {
			ok: false,
			fonte: "NOAA GOES-19 ABI B13 (RealEarth/SSEC)",
			frameKey: null,
			frameTime: null,
			previousFrameTime: null,
			luminanciaAtual: null,
			luminanciaAnterior: null,
			deltaLuminancia: null,
			tempTopoEstimadaC: null,
			deltaTempTopoC: null,
			tendenciaTopo: null,
			alvoLat: target.lat,
			alvoLon: target.lon,
			erro: msg,
		};
	}
}

/**
 * Busca a atividade e tendência de descargas elétricas no GOES-19 GLM
 * (corredor Oeste/Guarapuava + Campos Gerais/Ipiranga: tiles z=7 45/73 e 46/73).
 */
export async function fetchGlmLightningTrend(): Promise<GlmLightningAnalysis> {
	try {
		const frames = await fetchRealEarthTimes(GLM_LIGHTNING_PRODUCT);
		if (frames.length === 0) {
			throw new Error("Sem quadros GOES-19 GLM disponíveis");
		}
		const latest = frames[frames.length - 1];
		// GLM agrega em janelas de ~5 min: espaçamento de 15–20 min separa lotes distintos
		const prev = escolherFrameAnterior(frames, 15, 10, 30);
		const memoKey = `${latest.key}|${prev?.key ?? ""}`;
		const hit = glmMemo.get(memoKey);
		if (hit) return hit;

		const corridorTiles = [
			{ x: 45, y: 73 }, // Guarapuava / Serra da Esperança / Oeste de Ipiranga
			{ x: 46, y: 73 }, // Ipiranga / Ponta Grossa / Campos Gerais
		];

		const ipiPos = latLonToTilePx(IPIRANGA.lat, IPIRANGA.lon, TILE_ZOOM);

		const [atualTiles, anteriorTiles] = await Promise.all([
			Promise.all(
				corridorTiles.map((t) =>
					fetchRealEarthPng(GLM_LIGHTNING_PRODUCT, latest.key, t.x, t.y, TILE_ZOOM),
				),
			),
			prev
				? Promise.all(
						corridorTiles.map((t) =>
							fetchRealEarthPng(GLM_LIGHTNING_PRODUCT, prev.key, t.x, t.y, TILE_ZOOM).catch(
								() => null,
							),
						),
					)
				: Promise.resolve([null, null]),
		]);

		let pixelsAtivosAgora = 0;
		let intensidadeAgora = 0;
		let pixelsProximosIpiranga = 0;

		for (let i = 0; i < atualTiles.length; i++) {
			const c = contarAtividadeGlm(atualTiles[i]);
			pixelsAtivosAgora += c.pixels;
			intensidadeAgora += c.intensidade;
			// Subjanela ~80 km em torno de Ipiranga no tile 46/73 (e borda leste do 45/73)
			if (corridorTiles[i].x === ipiPos.x && corridorTiles[i].y === ipiPos.y) {
				const near = contarAtividadeGlm(atualTiles[i], {
					x0: Math.max(0, ipiPos.px - 28),
					y0: Math.max(0, ipiPos.py - 28),
					x1: Math.min(255, ipiPos.px + 28),
					y1: Math.min(255, ipiPos.py + 28),
				});
				pixelsProximosIpiranga += near.pixels;
			}
			if (corridorTiles[i].x === ipiPos.x - 1 && corridorTiles[i].y === ipiPos.y) {
				const nearWest = contarAtividadeGlm(atualTiles[i], {
					x0: 220,
					y0: Math.max(0, ipiPos.py - 28),
					x1: 255,
					y1: Math.min(255, ipiPos.py + 28),
				});
				pixelsProximosIpiranga += nearWest.pixels;
			}
		}

		let pixelsAtivosAntes = 0;
		let intensidadeAntes = 0;
		let temAnterior = false;
		for (const png of anteriorTiles) {
			if (!png) continue;
			temAnterior = true;
			const c = contarAtividadeGlm(png);
			pixelsAtivosAntes += c.pixels;
			intensidadeAntes += c.intensidade;
		}

		const { tendenciaRaios, variacaoPct } = temAnterior
			? classificarTendenciaRaios(
					pixelsAtivosAgora,
					pixelsAtivosAntes,
					intensidadeAgora,
					intensidadeAntes,
				)
			: {
					tendenciaRaios:
						pixelsAtivosAgora === 0 ? ("sem_raios" as const) : ("estavel" as const),
					variacaoPct: null,
				};

		const out: GlmLightningAnalysis = {
			ok: true,
			fonte: "NOAA GOES-19 GLM (RealEarth/SSEC)",
			frameKey: latest.key,
			frameTime: latest.time,
			previousFrameTime: prev?.time ?? null,
			pixelsAtivosAgora,
			pixelsAtivosAntes,
			intensidadeAgora,
			intensidadeAntes,
			variacaoPct,
			tendenciaRaios,
			pixelsProximosIpiranga,
			erro: null,
		};
		if (glmMemo.size > 16) glmMemo.clear();
		glmMemo.set(memoKey, out);
		return out;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.warn("GOES-19 GLM lightning falhou (auxiliar)", { error: msg });
		return {
			ok: false,
			fonte: "NOAA GOES-19 GLM (RealEarth/SSEC)",
			frameKey: null,
			frameTime: null,
			previousFrameTime: null,
			pixelsAtivosAgora: 0,
			pixelsAtivosAntes: 0,
			intensidadeAgora: 0,
			intensidadeAntes: 0,
			variacaoPct: null,
			tendenciaRaios: null,
			pixelsProximosIpiranga: 0,
			erro: msg,
		};
	}
}
