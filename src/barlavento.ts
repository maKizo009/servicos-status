import type {
	BarlaventoAnalysis,
	BarlaventoEstacao,
} from "./convective-indices.js";
import { logger } from "./logger.js";
import { haversineKm, type SoloCidade } from "./sigma-feed.js";

/**
 * Sentinela a barlavento (corredor Oeste: Guarapuava → Serra da Esperança →
 * Prudentópolis / Irati / Ivaí → Ipiranga).
 *
 * Objetivo: detectar a passagem de frente de rajada / *cold pool* 30–90 min
 * antes de chegar a Ipiranga:
 *  - queda brusca de temperatura (ΔT ≤ −3 °C em 1 h);
 *  - salto de pressão atmosférica (ΔP ≥ +1,2 hPa em 1 h);
 *  - rajadas fortes (≥ 42 km/h) com pouca chuva (< 5 mm/h) ou rajada severa (≥ 50 km/h).
 *
 * Fontes combinadas (fail-safe):
 *  1. Estações de solo do Sigma (`soloCidades`, quando disponíveis — WU/SIMEPAR/INMET);
 *  2. Consulta única em lote no Open-Meteo (4 cidades do corredor oeste em 1 request ~300 ms);
 *  3. METAR oficial (`aviationweather.gov`) para Cascavel (SBCA) como vigia regional a oeste.
 */

const IPIRANGA = { lat: -25.0244, lon: -50.5847 } as const;

export const SENTINELAS_OESTE = [
	{ cidade: "Guarapuava", lat: -25.3905, lon: -51.4626 },
	{ cidade: "Prudentópolis", lat: -25.2131, lon: -50.9778 },
	{ cidade: "Irati", lat: -25.4672, lon: -50.6511 },
	{ cidade: "Ivaí", lat: -25.0108, lon: -50.8578 },
] as const;

interface OpenMeteoBatchItem {
	current?: {
		time?: string;
		temperature_2m?: number;
		surface_pressure?: number;
		wind_speed_10m?: number;
		wind_gusts_10m?: number;
		wind_direction_10m?: number;
		precipitation?: number;
	};
	hourly?: {
		time?: string[];
		temperature_2m?: (number | null)[];
		surface_pressure?: (number | null)[];
		wind_gusts_10m?: (number | null)[];
		precipitation?: (number | null)[];
	};
}

interface MetarObs {
	icaoId?: string;
	name?: string;
	lat?: number;
	lon?: number;
	temp?: number;
	dewp?: number;
	wspd?: number;
	wgst?: number;
	wdir?: number;
	altim?: number;
	wxString?: string;
	obsTime?: number;
}

/** Avalia se uma estação a oeste apresenta assinatura de frente de rajada. Pura (testável). */
export function avaliarSinalFrenteRajada(est: {
	rajadaKmh: number | null;
	chuva1hMm: number | null;
	deltaTemp1hC: number | null;
	deltaPressao1hHpa: number | null;
}): { sinal: boolean; motivo: string | null } {
	const motivos: string[] = [];
	const raj = est.rajadaKmh;
	const chuva = est.chuva1hMm;
	if (raj != null && raj >= 50) {
		motivos.push(`rajada forte de ${Math.round(raj)} km/h`);
	} else if (raj != null && raj >= 42 && (chuva == null || chuva < 5)) {
		motivos.push(
			`rajada de ${Math.round(raj)} km/h com pouca chuva${chuva != null ? ` (${chuva.toFixed(1).replace(".", ",")} mm)` : ""}`,
		);
	}
	if (est.deltaTemp1hC != null && est.deltaTemp1hC <= -3) {
		motivos.push(
			`queda térmica de ${est.deltaTemp1hC.toFixed(1).replace(".", ",")} °C/h`,
		);
	}
	if (est.deltaPressao1hHpa != null && est.deltaPressao1hHpa >= 1.2) {
		motivos.push(
			`salto de pressão de +${est.deltaPressao1hHpa.toFixed(1).replace(".", ",")} hPa/h`,
		);
	}
	return {
		sinal: motivos.length > 0,
		motivo: motivos.length > 0 ? motivos.join(" · ") : null,
	};
}

/** Consolida lista de estações a barlavento num veredito único. Pura (testável). */
export function consolidarBarlavento(
	estacoes: BarlaventoEstacao[],
	fonte: string,
	agoraMs = Date.now(),
): BarlaventoAnalysis {
	const rajadas = estacoes
		.map((e) => e.rajadaKmh)
		.filter((v): v is number => v != null && Number.isFinite(v));
	const quedasTemp = estacoes
		.map((e) => e.deltaTemp1hC)
		.filter((v): v is number => v != null && Number.isFinite(v));
	const saltosP = estacoes
		.map((e) => e.deltaPressao1hHpa)
		.filter((v): v is number => v != null && Number.isFinite(v));

	const maxRajadaKmh = rajadas.length ? Math.max(...rajadas) : null;
	const maiorQuedaTemp1hC = quedasTemp.length ? Math.min(...quedasTemp) : null;
	const maiorSaltoPressao1hHpa = saltosP.length ? Math.max(...saltosP) : null;
	const comSinal = estacoes.filter((e) => e.sinalFrenteRajada);
	const alertaFrenteRajada = comSinal.length > 0;

	let resumo: string | null = null;
	if (alertaFrenteRajada) {
		const principal = comSinal[0];
		resumo = `Frente de rajada detectada a oeste em ${principal.cidade} (${principal.motivo}) — risco de ventania ao descer a Serra da Esperança.`;
	} else if (maxRajadaKmh != null && maxRajadaKmh >= 30) {
		const top = estacoes.find((e) => e.rajadaKmh === maxRajadaKmh);
		resumo = `Corredor oeste ativo: rajadas de até ${Math.round(maxRajadaKmh)} km/h em ${top?.cidade ?? "oeste"}, sem assinatura de frente de rajada severa.`;
	} else if (estacoes.length > 0) {
		resumo = "Corredor oeste (Guarapuava → Ivaí) sem rajadas fortes nem queda térmica brusca no momento.";
	}

	return {
		ok: estacoes.length > 0,
		atualizadoEm: agoraMs,
		fonte,
		alertaFrenteRajada,
		estacoes,
		maxRajadaKmh,
		maiorQuedaTemp1hC,
		maiorSaltoPressao1hHpa,
		resumo,
		erro: estacoes.length > 0 ? null : "Sem leituras no corredor oeste",
	};
}

function validNum(v: number | null | undefined): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

async function fetchOpenMeteoCorredorOeste(): Promise<BarlaventoEstacao[]> {
	const lats = SENTINELAS_OESTE.map((s) => s.lat).join(",");
	const lons = SENTINELAS_OESTE.map((s) => s.lon).join(",");
	const url =
		`https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}` +
		"&current=temperature_2m,surface_pressure,wind_speed_10m,wind_gusts_10m,wind_direction_10m,precipitation" +
		"&hourly=temperature_2m,surface_pressure,wind_gusts_10m,precipitation" +
		"&past_hours=2&forecast_hours=1&models=gfs_seamless&timezone=America%2FSao_Paulo";

	const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
	if (!res.ok) throw new Error(`Open-Meteo barlavento HTTP ${res.status}`);
	const raw = (await res.json()) as OpenMeteoBatchItem | OpenMeteoBatchItem[];
	const list = Array.isArray(raw) ? raw : [raw];

	const out: BarlaventoEstacao[] = [];
	for (let i = 0; i < Math.min(SENTINELAS_OESTE.length, list.length); i++) {
		const ref = SENTINELAS_OESTE[i];
		const item = list[i];
		const cur = item?.current;
		const hr = item?.hourly;
		const times = hr?.time ?? [];
		const curHour = cur?.time?.slice(0, 13);
		const idxNow = curHour
			? times.findIndex((t) => t.slice(0, 13) === curHour)
			: times.length - 1;
		const idxPrev = idxNow > 0 ? idxNow - 1 : -1;

		const tempC = validNum(cur?.temperature_2m);
		const prevTemp =
			idxPrev >= 0 ? validNum(hr?.temperature_2m?.[idxPrev]) : null;
		const deltaTemp1hC =
			tempC != null && prevTemp != null
				? Math.round((tempC - prevTemp) * 10) / 10
				: null;

		const pressaoHpa = validNum(cur?.surface_pressure);
		const prevPress =
			idxPrev >= 0 ? validNum(hr?.surface_pressure?.[idxPrev]) : null;
		const deltaPressao1hHpa =
			pressaoHpa != null && prevPress != null
				? Math.round((pressaoHpa - prevPress) * 10) / 10
				: null;

		const ventoKmh = validNum(cur?.wind_speed_10m);
		const rajadaKmh =
			validNum(cur?.wind_gusts_10m) ??
			(idxNow >= 0 ? validNum(hr?.wind_gusts_10m?.[idxNow]) : null);
		const ventoDirDeg = validNum(cur?.wind_direction_10m);
		const chuva1hMm =
			validNum(cur?.precipitation) ??
			(idxNow >= 0 ? validNum(hr?.precipitation?.[idxNow]) : null);

		const { sinal, motivo } = avaliarSinalFrenteRajada({
			rajadaKmh,
			chuva1hMm,
			deltaTemp1hC,
			deltaPressao1hHpa,
		});

		out.push({
			cidade: ref.cidade,
			fonte: "Open-Meteo GFS",
			lat: ref.lat,
			lon: ref.lon,
			distanciaIpirangaKm: Math.round(
				haversineKm(ref.lat, ref.lon, IPIRANGA.lat, IPIRANGA.lon),
			),
			tempC,
			deltaTemp1hC,
			pressaoHpa,
			deltaPressao1hHpa,
			ventoKmh,
			rajadaKmh,
			ventoDirDeg,
			chuva1hMm,
			sinalFrenteRajada: sinal,
			motivo,
		});
	}
	return out;
}

async function fetchMetarOeste(): Promise<BarlaventoEstacao | null> {
	try {
		const res = await fetch(
			"https://aviationweather.gov/api/data/metar?ids=SBCA&hours=2&format=json",
			{
				signal: AbortSignal.timeout(4_500),
				headers: { "User-Agent": "ServicosIpirangaStatus/1.0" },
			},
		);
		if (!res.ok) return null;
		const rows = (await res.json()) as MetarObs[];
		if (!Array.isArray(rows) || rows.length === 0) return null;
		rows.sort((a, b) => (b.obsTime ?? 0) - (a.obsTime ?? 0));
		const latest = rows[0];
		const prev = rows[1] ?? null;
		const ktToKmh = (kt: number | undefined) =>
			typeof kt === "number" && Number.isFinite(kt)
				? Math.round(kt * 1.852 * 10) / 10
				: null;
		const tempC = validNum(latest.temp);
		const prevTemp = validNum(prev?.temp);
		const deltaTemp1hC =
			tempC != null && prevTemp != null
				? Math.round((tempC - prevTemp) * 10) / 10
				: null;
		const pressaoHpa = validNum(latest.altim);
		const prevPress = validNum(prev?.altim);
		const deltaPressao1hHpa =
			pressaoHpa != null && prevPress != null
				? Math.round((pressaoHpa - prevPress) * 10) / 10
				: null;
		const ventoKmh = ktToKmh(latest.wspd);
		const rajadaKmh = ktToKmh(latest.wgst) ?? ventoKmh;
		const temTs = /TS|SQ/i.test(latest.wxString ?? "");
		const base = avaliarSinalFrenteRajada({
			rajadaKmh,
			chuva1hMm: null,
			deltaTemp1hC,
			deltaPressao1hHpa,
		});
		const sinal = base.sinal || (temTs && (rajadaKmh ?? 0) >= 35);
		const motivo =
			base.motivo ?? (temTs ? `METAR SBCA reportando ${latest.wxString}` : null);
		const lat = latest.lat ?? -25.0;
		const lon = latest.lon ?? -53.501;
		return {
			cidade: "Cascavel (METAR SBCA)",
			fonte: "METAR/DECEA",
			lat,
			lon,
			distanciaIpirangaKm: Math.round(
				haversineKm(lat, lon, IPIRANGA.lat, IPIRANGA.lon),
			),
			tempC,
			deltaTemp1hC,
			pressaoHpa,
			deltaPressao1hHpa,
			ventoKmh,
			rajadaKmh,
			ventoDirDeg: validNum(latest.wdir),
			chuva1hMm: null,
			sinalFrenteRajada: sinal,
			motivo,
		};
	} catch {
		return null;
	}
}

/**
 * Coleta a sentinela a barlavento mesclando estações medidas do Sigma (quando
 * disponíveis) com o corredor Open-Meteo GFS e o METAR de Cascavel (SBCA).
 * Nunca lança: degrada limpo em caso de falha de rede.
 */
export async function fetchSentinelaBarlavento(
	soloCidades?: SoloCidade[] | null,
): Promise<BarlaventoAnalysis> {
	const fontes: string[] = [];
	const porCidade = new Map<string, BarlaventoEstacao>();

	// 1. Aproveita estações reais do Sigma (WU/SIMEPAR/INMET) se o ciclo já trouxe
	const nomesOeste = new Set<string>(SENTINELAS_OESTE.map((s) => s.cidade));
	if (soloCidades?.length) {
		for (const s of soloCidades) {
			if (!nomesOeste.has(s.cidade) || s.stale) continue;
			const ref = SENTINELAS_OESTE.find((x) => x.cidade === s.cidade)!;
			const { sinal, motivo } = avaliarSinalFrenteRajada({
				rajadaKmh: s.rajada1hKmh,
				chuva1hMm: s.chuva1hMm,
				deltaTemp1hC: null,
				deltaPressao1hHpa: null,
			});
			porCidade.set(s.cidade, {
				cidade: s.cidade,
				fonte: `Sigma (${s.rede.toUpperCase()})`,
				lat: ref.lat,
				lon: ref.lon,
				distanciaIpirangaKm: Math.round(
					haversineKm(ref.lat, ref.lon, IPIRANGA.lat, IPIRANGA.lon),
				),
				tempC: null,
				deltaTemp1hC: null,
				pressaoHpa: null,
				deltaPressao1hHpa: null,
				ventoKmh: s.ventoKmh,
				rajadaKmh: s.rajada1hKmh ?? s.ventoKmh,
				ventoDirDeg: s.ventoDirDeg,
				chuva1hMm: s.chuva1hMm,
				sinalFrenteRajada: sinal,
				motivo,
			});
		}
		if (porCidade.size > 0) fontes.push("Sigma");
	}

	// 2. Consulta corredor oeste em lote no Open-Meteo + METAR SBCA em paralelo
	const [omEsts, metarSbca] = await Promise.all([
		fetchOpenMeteoCorredorOeste().catch((err) => {
			logger.warn("Barlavento Open-Meteo falhou", { error: String(err) });
			return [] as BarlaventoEstacao[];
		}),
		fetchMetarOeste(),
	]);

	if (omEsts.length > 0) {
		fontes.push("Open-Meteo GFS");
		for (const est of omEsts) {
			const existente = porCidade.get(est.cidade);
			if (!existente) {
				porCidade.set(est.cidade, est);
			} else {
				// Enriquece estação Sigma com ΔT e ΔP do modelo horário
				const merged: BarlaventoEstacao = {
					...existente,
					tempC: existente.tempC ?? est.tempC,
					deltaTemp1hC: est.deltaTemp1hC,
					pressaoHpa: existente.pressaoHpa ?? est.pressaoHpa,
					deltaPressao1hHpa: est.deltaPressao1hHpa,
					rajadaKmh:
						existente.rajadaKmh != null && est.rajadaKmh != null
							? Math.max(existente.rajadaKmh, est.rajadaKmh)
							: (existente.rajadaKmh ?? est.rajadaKmh),
				};
				const av = avaliarSinalFrenteRajada({
					rajadaKmh: merged.rajadaKmh,
					chuva1hMm: merged.chuva1hMm,
					deltaTemp1hC: merged.deltaTemp1hC,
					deltaPressao1hHpa: merged.deltaPressao1hHpa,
				});
				merged.sinalFrenteRajada = av.sinal;
				merged.motivo = av.motivo;
				porCidade.set(est.cidade, merged);
			}
		}
	}

	const estacoes = [...porCidade.values()];
	if (metarSbca) {
		fontes.push("METAR SBCA");
		estacoes.push(metarSbca);
	}
	estacoes.sort((a, b) => a.distanciaIpirangaKm - b.distanciaIpirangaKm);

	return consolidarBarlavento(
		estacoes,
		fontes.length ? fontes.join(" + ") : "indisponível",
	);
}
