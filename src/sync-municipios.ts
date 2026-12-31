/**
 * Projeção climática multi-município a partir da camada regional compartilhada.
 *
 * Princípio de eficiência (Vercel Hobby):
 *  - Radar RainViewer, GOES-19 IR, raios GLM, barlavento e CEMADEN/PR são
 *    coletados e decodificados 1 ÚNICA VEZ no ciclo principal.
 *  - Cada município adicional (ex.: Ponta Grossa, Imbituva, Ivaí) projeta os
 *    vetores do radar para suas coordenadas (~0,2 ms CPU), busca o clima local
 *    no Open-Meteo e persiste seu próprio estado em `weather_state_municipios`.
 */
import { buildAlertaUnificado } from "./alertas-oficiais.js";
import {
	type CemadenParanaRaw,
	fetchCemadenParanaRaw,
	filtrarCemadenParaMunicipio,
	maxAcumuladoFresco,
} from "./cemaden.js";
import { avaliarDiagnosticoTempestade } from "./convective-indices.js";
import { lerResumoRelatosTempo, saveWeatherStateCacheMunicipio } from "./db.js";
import { logger } from "./logger.js";
import type { MunicipioConfig } from "./municipios.js";
import {
	assessAllThreats,
	avaliarNucleoSevero,
	nearestStrongThreat,
	RELEVANCE_ZONES,
	type NowcastResult,
} from "./radar-analysis.js";
import type { WeatherState } from "./types.js";
import {
	fetchCurrentWeather,
	setCachedWeatherStateForMunicipio,
} from "./weather-collector.js";

/**
 * Reprojeta um NowcastResult já decodificado (mesmos frames e células do mosaico
 * regional) para o ponto central de outro município — 0 ms de decodificação PNG.
 */
export function projetarNowcastParaMunicipio(
	baseNowcast: NowcastResult | null | undefined,
	target: { lat: number; lon: number },
	tileSize = 512,
): NowcastResult | null {
	if (!baseNowcast || !baseNowcast.frames?.length) return null;
	const latest = baseNowcast.frames[baseNowcast.frames.length - 1];
	const threats =
		latest.cells.length > 0
			? assessAllThreats(latest.cells, target.lat, target.lon, tileSize)
			: [];
	const primaryThreat =
		threats.find((t) => t.relevanceZone === "alert" && t.movement) ??
		threats.find((t) => t.relevanceZone === "watch" && t.movement) ??
		threats.find((t) => t.threat?.approach === "approaching" && t.movement) ??
		threats.find((t) => t.movement) ??
		null;
	const globalMovement =
		primaryThreat?.movement ??
		latest.cells.find((c) => c.trackedMovement)?.trackedMovement ??
		null;
	const nearestStrong = threats.length > 0 ? nearestStrongThreat(threats) : null;

	return {
		analyzedAt: baseNowcast.analyzedAt,
		frames: baseNowcast.frames,
		framesTotal: baseNowcast.framesTotal ?? baseNowcast.frames.length,
		movement: globalMovement,
		currentMaxDbz: baseNowcast.currentMaxDbz,
		currentDominant: baseNowcast.currentDominant,
		nearestCell: nearestStrong ?? latest.cells[0] ?? null,
		threats,
	};
}

function textoRadarParaMunicipio(
	munNome: string,
	nowcast: NowcastResult | null,
): {
	alertLevel: "alert" | "watch" | "monitor";
	regionalRainAlert: string;
	radarSevero: boolean;
	radarKind: "nucleo" | "area" | null;
} {
	if (!nowcast) {
		return {
			alertLevel: "monitor",
			regionalRainAlert: `ℹ️ Monitoramento: sem leitura de radar disponível para ${munNome} no momento.`,
			radarSevero: false,
			radarKind: null,
		};
	}
	const alertThreats = nowcast.threats.filter((t) => t.relevanceZone === "alert");
	const watchThreats = nowcast.threats.filter((t) => t.relevanceZone === "watch");
	const alertLevel: "alert" | "watch" | "monitor" =
		alertThreats.length > 0
			? "alert"
			: watchThreats.length > 0
				? "watch"
				: "monitor";
	const veredito = avaliarNucleoSevero(nowcast.threats, 512);
	const nucleoSevero = veredito?.severo === true ? veredito.cell : null;
	const nearestAlert = alertThreats[0] ?? null;
	const nearestWatch = watchThreats[0] ?? null;
	const nucleoProximo = nearestStrongThreat(nowcast.threats);
	const radarKind =
		(nucleoSevero ?? nearestAlert ?? nearestWatch)?.kind ?? null;

	if (alertLevel === "alert" && nearestAlert) {
		const alvo = nucleoSevero ?? nearestAlert;
		const dist = Math.round(alvo.distToTargetKm);
		const eta =
			alvo.threat?.etaMin != null
				? ` (previsão em ~${Math.round(alvo.threat.etaMin)} min)`
				: "";
		const tipo =
			alvo.intensity === "extreme"
				? "Núcleo muito forte"
				: alvo.intensity === "heavy"
					? "Núcleo de chuva forte"
					: "Área de chuva moderada";
		return {
			alertLevel,
			radarSevero: Boolean(nucleoSevero),
			radarKind,
			regionalRainAlert: `⛈️ ${tipo} a ~${dist} km de ${munNome}, avançando em direção à cidade${eta}.`,
		};
	}

	if (alertLevel === "watch" && nearestWatch) {
		const dist = Math.round(nearestWatch.distToTargetKm);
		const tipo =
			nearestWatch.kind === "nucleo"
				? "Núcleo de chuva forte"
				: "Área de chuva moderada";
		return {
			alertLevel,
			radarSevero: false,
			radarKind,
			regionalRainAlert: `🌩️ Vigilância: ${tipo} no radar a ~${dist} km de ${munNome}. Acompanhe a evolução dos próximos quadros.`,
		};
	}

	const fortePerto =
		nucleoProximo !== null &&
		(nucleoProximo.intensity === "heavy" ||
			nucleoProximo.intensity === "extreme") &&
		nucleoProximo.distToTargetKm <= RELEVANCE_ZONES.nearStrongKm &&
		nucleoProximo.threat?.approach !== "receding";
	return {
		alertLevel: "monitor",
		radarSevero: false,
		radarKind,
		regionalRainAlert:
			fortePerto && nucleoProximo
				? `⛈️ Núcleo de chuva forte a ~${Math.round(nucleoProximo.distToTargetKm)} km de ${munNome}, sem rota direta para a cidade no momento.`
				: `ℹ️ Monitoramento: sem chuva relevante no radar a caminho de ${munNome}.`,
	};
}

function adaptarTextoMunicipio(texto: string, munNome: string): string {
	return texto.replace(/\bIpiranga\b/g, munNome);
}

/** Filtra a camada hidro regional para as estações configuradas no município. */
function filtrarHidroParaMunicipio(
	mun: MunicipioConfig,
	baseHidro: WeatherState["hidro"],
): WeatherState["hidro"] {
	if (mun.hidroModelo === "nenhum" || !mun.anaEstacoes.length || !baseHidro) {
		return null;
	}
	const codigos = new Set(mun.anaEstacoes.map((e) => e.codigo));
	const estacoes = baseHidro.estacoes.filter((s) => codigos.has(s.codigo));
	if (!estacoes.length) return null;
	return {
		...baseHidro,
		estacoes,
		previsao: mun.hidroModelo === "bitumirim_uvaia" ? baseHidro.previsao : null,
	};
}

/**
 * Monta um WeatherState completo para um município secundário reaproveitando
 * radar, satélite GOES-19, GLM, barlavento e CEMADEN/PR já baixados.
 */
export async function construirWeatherStateMunicipio(
	mun: MunicipioConfig,
	baseState: WeatherState,
	cemadenRaw?: CemadenParanaRaw | null,
): Promise<WeatherState> {
	const agoraMs = Date.now();
	const weatherInfo = await fetchCurrentWeather(mun.lat, mun.lon);
	const nowcast = projetarNowcastParaMunicipio(baseState.nowcast, mun, 512);
	const radarInfo = textoRadarParaMunicipio(mun.nome, nowcast);

	const rotulosCemaden: Record<number, string> = {};
	for (const e of mun.cemadenEstacoes) {
		rotulosCemaden[e.id] = e.rotulo;
	}
	const cemaden = cemadenRaw
		? filtrarCemadenParaMunicipio(cemadenRaw, mun.codigoIbge, rotulosCemaden)
		: { estacoes: [], fonte: "Cemaden", atualizadoEm: null, erro: null };
	const temCemaden = cemaden.estacoes.length > 0;

	const hidro = filtrarHidroParaMunicipio(mun, baseState.hidro);
	const relatos24h = await lerResumoRelatosTempo(agoraMs - 24 * 3600_000, mun.slug).catch(
		() => undefined,
	);

	const diagnosticoTempestade = avaliarDiagnosticoTempestade({
		instabilidade: weatherInfo.instabilidade ?? null,
		nowcast,
		goesSatelite: baseState.goesSatelite ?? null,
		raiosGlm: baseState.raiosGlm ?? null,
		barlavento: baseState.barlavento ?? null,
		historicoDissipacao: null,
		agoraMs,
	});

	const acc1hrMax = temCemaden
		? maxAcumuladoFresco(cemaden.estacoes, (e) => e.acc1hr)
		: null;
	const acc6hrMax = temCemaden
		? maxAcumuladoFresco(cemaden.estacoes, (e) => e.acc6hr)
		: null;
	const acc24hrMax = temCemaden
		? maxAcumuladoFresco(cemaden.estacoes, (e) => e.acc24hr)
		: null;
	const ecmwfProx6hMm = weatherInfo.hourlyForecast.length
		? weatherInfo.hourlyForecast.reduce((s, p) => s + (p.precipitationMm || 0), 0)
		: null;

	const alertaBruto = buildAlertaUnificado(
		{
			acc1hrMax,
			acc6hrMax,
			acc24hrMax,
			pluviometroSemDado: false,
			ecmwfPct: weatherInfo.rainProbabilityPct,
			ecmwfProx6hMm,
			capeJkg: weatherInfo.instabilidade?.cape ?? null,
			radarAlertLevel: radarInfo.alertLevel,
			radarSevero: radarInfo.radarSevero,
			radarKind: radarInfo.radarKind,
			hidroWatch: Boolean(
				hidro && (hidro.riscoCheia !== "ok" || hidro.riscoEnxurrada !== "ok"),
			),
		},
		null,
	);
	const alertaUnificado = {
		...alertaBruto,
		titulo: adaptarTextoMunicipio(alertaBruto.titulo, mun.nome),
		descricao: adaptarTextoMunicipio(alertaBruto.descricao, mun.nome),
		motivos: alertaBruto.motivos.map((m) => adaptarTextoMunicipio(m, mun.nome)),
	};

	const resumoDiag =
		diagnosticoTempestade.cenario !== "sem_ameaca"
			? ` ${adaptarTextoMunicipio(diagnosticoTempestade.resumoCurto, mun.nome)}`
			: "";
	const boletimTexto = `${radarInfo.regionalRainAlert}${resumoDiag} Temperatura em torno de ${weatherInfo.tempC} °C (${weatherInfo.condition.toLowerCase()}), chance de chuva de ${weatherInfo.rainProbabilityPct}% na próxima hora em ${mun.nome}.`;

	const state: WeatherState = {
		municipio: mun.nome,
		tempC: weatherInfo.tempC,
		condition: weatherInfo.condition,
		rainProbabilityPct: weatherInfo.rainProbabilityPct,
		windKmh: weatherInfo.windKmh,
		humidityPct: weatherInfo.humidityPct,
		hourlyForecast: weatherInfo.hourlyForecast,
		instabilidade: weatherInfo.instabilidade ?? null,
		fonteOpenMeteo: { ok: weatherInfo.ok, erro: weatherInfo.erro },
		radar: baseState.radar,
		nowcast: nowcast ?? undefined,
		nowcastBulletin: {
			text: boletimTexto,
			source: "heuristic",
			generatedAt: agoraMs,
		},
		bulletin: {
			bulletin: boletimTexto,
			source: "heuristic",
			generatedAt: agoraMs,
		},
		regionalRainAlert: radarInfo.regionalRainAlert,
		hasRegionalRain: Boolean(
			baseState.hasRegionalRain || (nowcast && nowcast.threats.length > 0),
		),
		alertLevel: radarInfo.alertLevel,
		radarSevero: radarInfo.radarSevero,
		radarSeveroConfirmado: radarInfo.radarSevero,
		radarKind: radarInfo.radarKind,
		cemaden: temCemaden ? cemaden : null,
		hidro,
		alertasOficiais: null,
		alertaUnificado,
		goesSatelite: baseState.goesSatelite ?? null,
		raiosGlm: baseState.raiosGlm ?? null,
		barlavento: baseState.barlavento ?? null,
		diagnosticoTempestade: {
			...diagnosticoTempestade,
			resumoCurto: adaptarTextoMunicipio(diagnosticoTempestade.resumoCurto, mun.nome),
		},
		historicoDissipacao: relatos24h
			? {
					dias: 30,
					episodiosConcluidos: 0,
					pctEnfraqueceu: 0,
					pctChegouMolhando: 0,
					episodiosOeste: 0,
					pctOesteEnfraqueceu: 0,
					relatosUltimas24h: relatos24h,
				}
			: null,
		updatedAt: agoraMs,
	};

	return state;
}

/**
 * Sincroniza todos os municípios secundários ativos (todos exceto `ipiranga`)
 * reaproveitando a camada regional do ciclo principal e persistindo no Turso.
 */
export async function syncMunicipiosSecundarios(
	baseState: WeatherState,
	municipios: MunicipioConfig[],
): Promise<Map<string, WeatherState>> {
	const results = new Map<string, WeatherState>();
	// Garante espelho de ipiranga na nova tabela chaveada por slug
	try {
		setCachedWeatherStateForMunicipio("ipiranga", baseState);
		await saveWeatherStateCacheMunicipio("ipiranga", JSON.stringify(baseState));
		results.set("ipiranga", baseState);
	} catch (err) {
		logger.warn("Falha ao espelhar estado de ipiranga em weather_state_municipios", {
			error: err instanceof Error ? err.message : String(err),
		});
	}

	const secundarios = municipios.filter((m) => m.ativo && m.slug !== "ipiranga");
	if (secundarios.length === 0) return results;

	const cemadenRaw = await fetchCemadenParanaRaw().catch(() => null);

	await Promise.all(
		secundarios.map(async (mun) => {
			try {
				const st = await construirWeatherStateMunicipio(mun, baseState, cemadenRaw);
				setCachedWeatherStateForMunicipio(mun.slug, st);
				await saveWeatherStateCacheMunicipio(mun.slug, JSON.stringify(st));
				results.set(mun.slug, st);
				logger.info("Estado climático projetado para município", {
					municipio: mun.slug,
					tempC: st.tempC,
					nivel: st.alertaUnificado?.nivel,
					ameacas: st.nowcast?.threats.length ?? 0,
				});
			} catch (err) {
				logger.warn("Falha ao sincronizar município secundário", {
					municipio: mun.slug,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}),
	);

	return results;
}
