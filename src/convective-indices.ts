import type { NowcastResult, ThreatCell } from "./radar-analysis.js";

/**
 * Índices convectivos, sustentação de tempestade e risco de frente de rajada.
 *
 * Física do problema em Ipiranga/PR:
 *  - Núcleos que se formam no 3º Planalto (Guarapuava, ~1.100 m) e descem a
 *    Serra da Esperança rumo ao 2º Planalto (Ipiranga, ~800 m) frequentemente
 *    transicionam para tempestades dominadas por *outflow*: o núcleo de chuva
 *    forte perde sustentação e encolhe, mas a piscina de ar frio dispara na
 *    frente gerando ventania forte e nuvens baixas (arcus/scud) correndo rápido.
 *
 * Tudo neste módulo é PURO (sem I/O), combinando apenas sinais medidos:
 *  - Ambiente (CAPE, CIN, Cisalhamento 0–6 km, UR 700/500 hPa, Spread T−Td)
 *  - Tendência multi-frame do radar (ΔdBZ, ΔÁrea, razão convectivo/estratiforme)
 *  - Tendência do topo das nuvens no satélite GOES-19 IR (esfriando vs. aquecendo)
 *  - Tendência de descargas elétricas no GOES-19 GLM (lightning jump vs. queda)
 *  - Sentinela a barlavento (Guarapuava/Irati/Prudentópolis/Ivaí — rajadas, ΔT, ΔP)
 */

export interface InstabilidadeAtmosferica {
	cape: number | null;
	cin: number | null;
	liftedIndex?: number | null;
	dewPointC?: number | null;
	/** Diferença T − Td em superfície (°C): valores altos aumentam evaporação e rajadas */
	spreadTTdC?: number | null;
	/** Umidade relativa em 700 hPa (~3 km) */
	rh700Pct?: number | null;
	/** Umidade relativa em 500 hPa (~5,5 km) */
	rh500Pct?: number | null;
	/** Cisalhamento vetorial 0–6 km (diferença entre vento em 500 hPa e 925 hPa/10m, em km/h) */
	shear06Kmh?: number | null;
	/** Rajadas de vento previstas/estimadas a 10 m (km/h) */
	windGusts10mKmh?: number | null;
	/** Pressão atmosférica em superfície (hPa) */
	surfacePressureHpa?: number | null;
	validoPara: string;
	fuso: string;
	fonte: string;
	consultadoEm: number;
}

export interface GoesSatelliteAnalysis {
	ok: boolean;
	fonte: string;
	frameKey: string | null;
	frameTime: number | null;
	previousFrameTime: number | null;
	/** Luminância média dos 10% pixels mais frios (0–255; mais alto = topo mais frio) */
	luminanciaAtual: number | null;
	luminanciaAnterior: number | null;
	deltaLuminancia: number | null;
	/** Estimativa aproximada de temperatura de brilho (°C) pela escala Clean IR */
	tempTopoEstimadaC: number | null;
	/** Negativo = topo esfriando (crescendo); positivo = topo aquecendo (colapsando) */
	deltaTempTopoC: number | null;
	tendenciaTopo: "esfriando" | "estavel" | "aquecendo" | null;
	alvoLat?: number | null;
	alvoLon?: number | null;
	erro?: string | null;
}

export interface GlmLightningAnalysis {
	ok: boolean;
	fonte: string;
	frameKey: string | null;
	frameTime: number | null;
	previousFrameTime: number | null;
	/** Pixels ativos de densidade de grupos GLM no corredor de aproximação (quadro atual) */
	pixelsAtivosAgora: number;
	/** Pixels ativos no quadro anterior (~15-20 min antes) */
	pixelsAtivosAntes: number;
	/** Soma ponderada de intensidade GLM no corredor (quadro atual) */
	intensidadeAgora: number;
	/** Soma ponderada de intensidade GLM no quadro anterior */
	intensidadeAntes: number;
	/** Variação percentual de atividade elétrica (%) */
	variacaoPct: number | null;
	tendenciaRaios: "saltando" | "estavel" | "caindo" | "sem_raios" | null;
	/** Pixels ativos especificamente em torno de Ipiranga (raio ~80 km) */
	pixelsProximosIpiranga?: number;
	erro?: string | null;
}

export interface BarlaventoEstacao {
	cidade: string;
	fonte: string;
	lat: number;
	lon: number;
	distanciaIpirangaKm: number;
	tempC: number | null;
	/** Variação de temperatura em 1 h (°C): negativo = esfriou (piscina fria) */
	deltaTemp1hC: number | null;
	pressaoHpa: number | null;
	/** Variação de pressão em 1 h (hPa): positivo = salto de pressão (frente de rajada) */
	deltaPressao1hHpa: number | null;
	ventoKmh: number | null;
	rajadaKmh: number | null;
	ventoDirDeg: number | null;
	chuva1hMm: number | null;
	/** Assinatura de frente de rajada detectada nesta estação */
	sinalFrenteRajada: boolean;
	motivo?: string | null;
}

export interface BarlaventoAnalysis {
	ok: boolean;
	atualizadoEm: number;
	fonte: string;
	alertaFrenteRajada: boolean;
	estacoes: BarlaventoEstacao[];
	maxRajadaKmh: number | null;
	maiorQuedaTemp1hC: number | null;
	maiorSaltoPressao1hHpa: number | null;
	resumo: string | null;
	erro?: string | null;
}

export interface HistoricoDissipacaoPublico {
	dias: number;
	episodiosConcluidos: number;
	pctEnfraqueceu: number;
	pctChegouMolhando: number;
	/** Estatística filtrada para núcleos vindos do quadrante oeste (Serra da Esperança) */
	episodiosOeste: number;
	pctOesteEnfraqueceu: number;
	relatosUltimas24h?: {
		total: number;
		ventania: number;
		chuvaForte: number;
		granizo: number;
		passouAoLado: number;
	};
}

export interface StormDiagnosis {
	sustentacao: "alta" | "media" | "baixa";
	sustentacaoScore: number;
	riscoFrenteRajada: "alto" | "moderado" | "baixo";
	rajadaScore: number;
	cenario:
		| "chegada_intensa"
		| "frente_de_rajada"
		| "misto_atencao"
		| "dissipacao_provavel"
		| "sem_ameaca";
	resumoCurto: string;
	fatoresSustentacao: string[];
	fatoresRajada: string[];
	/** True quando o núcleo principal vem do setor oeste (Guarapuava / Serra da Esperança) */
	fatorSerraEsperanca: boolean;
	atualizadoEm: number;
}

/**
 * Calcula o módulo do cisalhamento vetorial (em km/h) entre dois níveis de vento.
 * Convenção meteorológica: direção = de onde o vento sopra (0=N, 90=L, 180=S, 270=O).
 */
export function calcularCisalhamentoVetorKmh(
	wsTopKmh: number | null | undefined,
	wdTopDeg: number | null | undefined,
	wsLowKmh: number | null | undefined,
	wdLowDeg: number | null | undefined,
): number | null {
	if (
		wsTopKmh == null ||
		wdTopDeg == null ||
		wsLowKmh == null ||
		wdLowDeg == null ||
		!Number.isFinite(wsTopKmh) ||
		!Number.isFinite(wdTopDeg) ||
		!Number.isFinite(wsLowKmh) ||
		!Number.isFinite(wdLowDeg)
	) {
		return null;
	}
	const rTop = (wdTopDeg * Math.PI) / 180;
	const rLow = (wdLowDeg * Math.PI) / 180;
	const uTop = -wsTopKmh * Math.sin(rTop);
	const vTop = -wsTopKmh * Math.cos(rTop);
	const uLow = -wsLowKmh * Math.sin(rLow);
	const vLow = -wsLowKmh * Math.cos(rLow);
	return Math.round(Math.hypot(uTop - uLow, vTop - vLow) * 10) / 10;
}

/** Verifica se a célula está no corredor oeste (Serra da Esperança / Guarapuava → Ipiranga). */
export function ehCorredorOeste(
	cell: { lat: number; lon: number },
	targetLat = -25.0244,
	targetLon = -50.5847,
): boolean {
	// Oeste/SW/NW de Ipiranga: longitude menor que Ipiranga e dentro da faixa de latitude do corredor
	const dLon = cell.lon - targetLon;
	const dLat = Math.abs(cell.lat - targetLat);
	return dLon < -0.1 && dLon > -2.2 && dLat < 1.3;
}

function clamp(v: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, Math.round(v)));
}

/**
 * Seleciona a ameaça principal para diagnóstico de chegada vs. dissipação:
 * prioriza núcleos em alerta/vigilância ou aproximando-se de Ipiranga.
 */
export function selecionarAmeacaDiagnostico(
	nowcast?: NowcastResult | null,
): ThreatCell | null {
	const threats = nowcast?.threats ?? [];
	if (!threats.length) return null;
	return (
		threats.find((t) => t.relevanceZone === "alert" && t.kind === "nucleo") ??
		threats.find((t) => t.relevanceZone === "alert") ??
		threats.find((t) => t.relevanceZone === "watch" && t.kind === "nucleo") ??
		threats.find((t) => t.relevanceZone === "watch") ??
		threats.find(
			(t) =>
				t.threat?.approach === "approaching" &&
				t.distToTargetKm <= 180 &&
				t.kind === "nucleo",
		) ??
		threats.find((t) => t.distToTargetKm <= 120) ??
		null
	);
}

/**
 * Funde ambiente convectivo + tendência do radar + GOES IR + GLM raios +
 * sentinela a barlavento para estimar se o núcleo tem sustentação para chegar
 * forte ou se tende a dissipar gerando frente de rajada (ventania + nuvens rápidas).
 */
export function avaliarDiagnosticoTempestade(input: {
	instabilidade?: InstabilidadeAtmosferica | null;
	nowcast?: NowcastResult | null;
	goesSatelite?: GoesSatelliteAnalysis | null;
	raiosGlm?: GlmLightningAnalysis | null;
	barlavento?: BarlaventoAnalysis | null;
	historicoDissipacao?: HistoricoDissipacaoPublico | null;
	agoraMs?: number;
}): StormDiagnosis {
	const inst = input.instabilidade ?? null;
	const amea = selecionarAmeacaDiagnostico(input.nowcast);
	const goes = input.goesSatelite?.ok ? input.goesSatelite : null;
	const glm = input.raiosGlm?.ok ? input.raiosGlm : null;
	const barl = input.barlavento?.ok ? input.barlavento : null;
	const agoraMs = input.agoraMs ?? Date.now();

	const fatoresSustentacao: string[] = [];
	const fatoresRajada: string[] = [];

	let sust = 50;
	let rajada = 20;

	// ---- 1. Ambiente termodinâmico e cinemático (Open-Meteo) ----
	if (inst?.cape != null) {
		if (inst.cape >= 1500) {
			sust += 18;
			rajada += 15;
			fatoresSustentacao.push(`CAPE elevado (${Math.round(inst.cape)} J/kg) fornece energia forte`);
		} else if (inst.cape >= 800) {
			sust += 10;
			rajada += 8;
			fatoresSustentacao.push(`CAPE moderado (${Math.round(inst.cape)} J/kg) sustenta convecção`);
		} else if (inst.cape < 300) {
			sust -= 18;
			fatoresSustentacao.push(`CAPE baixo (${Math.round(inst.cape)} J/kg) limita novos núcleos`);
		}
	}

	if (inst?.cin != null) {
		const absCin = Math.abs(inst.cin);
		if (absCin >= 80) {
			sust -= 20;
			rajada += 10;
			fatoresSustentacao.push(`CIN alto (${Math.round(absCin)} J/kg) tende a sufocar a célula na chegada`);
		} else if (absCin >= 35) {
			sust -= 10;
			fatoresSustentacao.push(`CIN moderado (${Math.round(absCin)} J/kg) oferece resistência em baixos níveis`);
		} else if (absCin <= 15) {
			sust += 8;
			fatoresSustentacao.push(`CIN baixo (${Math.round(absCin)} J/kg) sem tampa térmica bloqueando`);
		}
	}

	if (inst?.shear06Kmh != null) {
		if (inst.shear06Kmh >= 45) {
			sust += 16;
			rajada += 12;
			fatoresSustentacao.push(
				`Cisalhamento 0–6 km organizado (${Math.round(inst.shear06Kmh)} km/h) ajuda o sistema a cruzar a serra`,
			);
		} else if (inst.shear06Kmh >= 28) {
			sust += 5;
			fatoresSustentacao.push(
				`Cisalhamento 0–6 km moderado (${Math.round(inst.shear06Kmh)} km/h)`,
			);
		} else {
			sust -= 14;
			rajada += 14;
			fatoresSustentacao.push(
				`Cisalhamento fraco (${Math.round(inst.shear06Kmh)} km/h) favorece colapso rápido em frente de rajada`,
			);
			fatoresRajada.push(
				`Cisalhamento baixo (${Math.round(inst.shear06Kmh)} km/h) favorece desacoplamento da piscina fria`,
			);
		}
	}

	// Ar seco em médios níveis (700/500 hPa) e spread T−Td em superfície = motor de downburst/gust front
	const minRhMid =
		inst?.rh700Pct != null && inst?.rh500Pct != null
			? Math.min(inst.rh700Pct, inst.rh500Pct)
			: (inst?.rh500Pct ?? inst?.rh700Pct ?? null);
	if (minRhMid != null && minRhMid <= 45) {
		rajada += 22;
		sust -= 6;
		const nivel =
			inst?.rh500Pct != null && inst.rh500Pct <= 45
				? `500 hPa (${Math.round(inst.rh500Pct)}%)`
				: `700 hPa (${Math.round(minRhMid)}%)`;
		fatoresRajada.push(
			`Ar seco em altitude em ${nivel} intensifica evaporação e rajadas descendentes`,
		);
	} else if (minRhMid != null && minRhMid <= 60) {
		rajada += 10;
		fatoresRajada.push(
			`Umidade moderada/baixa em médios níveis (${Math.round(minRhMid)}%) aumenta potencial de rajadas`,
		);
	}

	if (inst?.spreadTTdC != null) {
		if (inst.spreadTTdC >= 10) {
			rajada += 18;
			sust -= 5;
			fatoresRajada.push(
				`Base seca em superfície (T−Td ${inst.spreadTTdC.toFixed(1).replace(".", ",")} °C) favorece ventania forte e virga`,
			);
		} else if (inst.spreadTTdC >= 7) {
			rajada += 9;
			fatoresRajada.push(
				`Spread T−Td de ${inst.spreadTTdC.toFixed(1).replace(".", ",")} °C favorece rajadas na chegada`,
			);
		}
	}

	if (inst?.windGusts10mKmh != null && inst.windGusts10mKmh >= 40) {
		rajada += 12;
		fatoresRajada.push(
			`Modelo projeta rajadas de até ${Math.round(inst.windGusts10mKmh)} km/h em superfície`,
		);
	}

	// ---- 2. Tendência multi-frame do radar ----
	let fatorSerraEsperanca = false;
	if (amea) {
		const mv = amea.movement;
		const tend = amea.tendencia ?? mv?.tendencia ?? null;
		fatorSerraEsperanca = ehCorredorOeste(amea);

		if (tend === "intensificando") {
			sust += 18;
			rajada += 10;
			const extra =
				mv?.deltaAreaPct != null && mv.deltaAreaPct >= 20
					? ` e área +${mv.deltaAreaPct}%`
					: "";
			fatoresSustentacao.push(
				`Núcleo no radar em intensificação (${amea.maxDbz} dBZ${extra})`,
			);
		} else if (tend === "enfraquecendo") {
			sust -= 24;
			rajada += 16;
			const dDbz = mv?.deltaDbzJanela ?? mv?.deltaDbz;
			const dArea = mv?.deltaAreaPct;
			const det = [
				dDbz != null ? `Δ${dDbz} dBZ` : null,
				dArea != null ? `área ${dArea > 0 ? "+" : ""}${dArea}%` : null,
			]
				.filter(Boolean)
				.join(", ");
			fatoresSustentacao.push(
				`Núcleo no radar enfraquecendo no trajeto${det ? ` (${det})` : ""}`,
			);
			fatoresRajada.push(
				"Enfraquecimento do núcleo em aproximação costuma liberar frente de rajada à frente da chuva",
			);
		}

		if (mv?.sinalDissipacaoOutflow) {
			sust -= 16;
			rajada += 24;
			fatoresRajada.push(
				"Assinatura de outflow no radar: núcleo forte encolhendo enquanto a área fraca/estratiforme se espalha",
			);
		}

		if (amea.isolado && (amea.framesVivo ?? 1) <= 2) {
			sust -= 10;
			fatoresSustentacao.push(
				"Célula isolada e recente no radar (tende a ciclo de vida mais curto)",
			);
		} else if (!amea.isolado && (amea.framesVivo ?? 0) >= 4) {
			sust += 10;
			fatoresSustentacao.push(
				`Sistema organizado e persistente (${amea.framesVivo} quadros seguidos)`,
			);
		}

		if (fatorSerraEsperanca) {
			sust -= 6;
			rajada += 8;
			fatoresRajada.push(
				"Aproximação pelo setor oeste (descida da Serra da Esperança favorece rajadas e perda de força do núcleo)",
			);
		}
	}

	// ---- 3. Satélite GOES-19 IR (tendência de topo das nuvens) ----
	if (goes?.tendenciaTopo === "esfriando") {
		sust += 14;
		fatoresSustentacao.push(
			`Satélite GOES-19 mostra topos esfriando${goes.tempTopoEstimadaC != null ? ` (~${Math.round(goes.tempTopoEstimadaC)} °C)` : ""} — corrente ascendente ativa`,
		);
	} else if (goes?.tendenciaTopo === "aquecendo") {
		sust -= 16;
		rajada += 10;
		fatoresSustentacao.push(
			`Satélite GOES-19 mostra topos aquecendo${goes.tempTopoEstimadaC != null ? ` (~${Math.round(goes.tempTopoEstimadaC)} °C)` : ""} — nuvem entrando em colapso`,
		);
		fatoresRajada.push("Colapso do topo no satélite costuma preceder rajadas descendentes");
	}

	// ---- 4. Descargas elétricas GOES-19 GLM ----
	if (glm?.tendenciaRaios === "saltando") {
		sust += 14;
		rajada += 14;
		fatoresSustentacao.push(
			`Salto de raios no GOES-19 GLM${glm.variacaoPct != null ? ` (+${glm.variacaoPct}%)` : ""} indica núcleo vigoroso`,
		);
		fatoresRajada.push("Aumento súbito de descargas elétricas (lightning jump) associado a rajadas");
	} else if (glm?.tendenciaRaios === "caindo") {
		sust -= 14;
		rajada += 8;
		fatoresSustentacao.push(
			`Queda na taxa de raios no GLM${glm.variacaoPct != null ? ` (${glm.variacaoPct}%)` : ""} sinaliza perda de corrente ascendente`,
		);
	}

	// ---- 5. Sentinela a barlavento (Guarapuava / Irati / Prudentópolis / Ivaí) ----
	if (barl?.alertaFrenteRajada) {
		rajada += 24;
		fatoresRajada.push(
			barl.resumo ||
				"Estações a oeste registraram assinatura de frente de rajada (vento forte / queda térmica / salto de pressão)",
		);
	} else if (barl?.maxRajadaKmh != null && barl.maxRajadaKmh >= 40) {
		rajada += 12;
		fatoresRajada.push(
			`Rajadas de ${Math.round(barl.maxRajadaKmh)} km/h medidas no corredor oeste`,
		);
	}

	// ---- 6. Calibração histórica local (Livro da Dissipação) ----
	const hist = input.historicoDissipacao;
	if (hist && hist.episodiosConcluidos >= 8 && fatorSerraEsperanca && hist.episodiosOeste >= 5) {
		if (hist.pctOesteEnfraqueceu >= 60) {
			sust -= 5;
			fatoresSustentacao.push(
				`Histórico local (${hist.dias} d): ${Math.round(hist.pctOesteEnfraqueceu)}% dos núcleos vindos do oeste perderam força antes de Ipiranga`,
			);
		}
	}

	const sustentacaoScore = clamp(sust, 0, 100);
	const rajadaScore = clamp(rajada, 0, 100);

	const sustentacao: StormDiagnosis["sustentacao"] =
		sustentacaoScore >= 65 ? "alta" : sustentacaoScore >= 40 ? "media" : "baixa";
	const riscoFrenteRajada: StormDiagnosis["riscoFrenteRajada"] =
		rajadaScore >= 62 ? "alto" : rajadaScore >= 38 ? "moderado" : "baixo";

	let cenario: StormDiagnosis["cenario"];
	let resumoCurto: string;

	if (!amea && !barl?.alertaFrenteRajada) {
		cenario = "sem_ameaca";
		if (riscoFrenteRajada === "alto" && (inst?.cape ?? 0) >= 800) {
			resumoCurto =
				"Sem núcleo iminente no radar agora, mas o ambiente favorece rajadas fortes se novas células avançarem.";
		} else {
			resumoCurto =
				"Sem célula ativa em rota direta para Ipiranga no momento.";
		}
	} else if (sustentacao === "baixa" && riscoFrenteRajada !== "baixo") {
		cenario = "frente_de_rajada";
		resumoCurto =
			"Tendência de o núcleo perder força antes de chegar, com risco de ventania e nuvens baixas rápidas (frente de rajada).";
	} else if (sustentacao === "alta" && riscoFrenteRajada === "alto") {
		cenario = "chegada_intensa";
		resumoCurto =
			"Núcleo com boa sustentação para chegar intenso e alto risco de rajadas fortes na chegada — acompanhe o radar.";
	} else if (sustentacao === "alta") {
		cenario = "chegada_intensa";
		resumoCurto =
			"Condições favoráveis para o núcleo manter força ao se aproximar de Ipiranga.";
	} else if (sustentacao === "baixa") {
		cenario = "dissipacao_provavel";
		resumoCurto =
			"Sinais de enfraquecimento no caminho — o núcleo pode dissipar ou chegar bem mais fraco em Ipiranga.";
	} else {
		cenario = "misto_atencao";
		resumoCurto =
			riscoFrenteRajada === "alto"
				? "Sustentação moderada do núcleo, mas com risco alto de ventania e nuvens rápidas na dianteira da chuva."
				: "Sustentação moderada: o núcleo pode oscilar ao cruzar a Serra da Esperança; acompanhe os próximos quadros.";
	}

	return {
		sustentacao,
		sustentacaoScore,
		riscoFrenteRajada,
		rajadaScore,
		cenario,
		resumoCurto,
		fatoresSustentacao,
		fatoresRajada,
		fatorSerraEsperanca,
		atualizadoEm: agoraMs,
	};
}

export interface RelatoCruzamentoRadar {
	radarFrameTs: number | null;
	radarDefasagemMin: number | null;
	radarDbzLocal: number | null;
	radarDistNucleoKm: number | null;
	radarTendencia: string | null;
	radarOutflow: boolean;
	radarCenario: string | null;
	capeJkg: number | null;
	shear06Kmh: number | null;
	barlaventoAlerta: boolean;
}

function haversineRelatoKm(
	lat1: number,
	lon1: number,
	lat2: number,
	lon2: number,
): number {
	const R = 6371;
	const dLat = ((lat2 - lat1) * Math.PI) / 180;
	const dLon = ((lon2 - lon1) * Math.PI) / 180;
	const a =
		Math.sin(dLat / 2) ** 2 +
		Math.cos((lat1 * Math.PI) / 180) *
			Math.cos((lat2 * Math.PI) / 180) *
			Math.sin(dLon / 2) ** 2;
	return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Cruza o horário e a localidade aproximada (do catálogo de bairros/localidades,
 * sem GPS) de um relato de morador com a imagem de radar já em cache.
 * Zero decodificação extra de PNG (0 ms de CPU adicional na Vercel).
 */
export function cruzarRelatoComRadar(
	state: {
		radar?: { radar?: { past?: Array<{ time: number }> } } | null;
		nowcast?: NowcastResult | null;
		instabilidade?: InstabilidadeAtmosferica | null;
		barlavento?: BarlaventoAnalysis | null;
		diagnosticoTempestade?: StormDiagnosis | null;
	} | null,
	agoraMs = Date.now(),
	ponto?: { lat?: number | null; lon?: number | null } | null,
	municipio?: {
		lat: number;
		lon: number;
		bbox?: { minLat: number; maxLat: number; minLon: number; maxLon: number };
	} | null,
): RelatoCruzamentoRadar {
	// Valida coordenada dentro dos limites do município (padrão: Ipiranga); caso contrário usa sede.
	const minLat = municipio?.bbox ? municipio.bbox.minLat - 0.15 : -25.4;
	const maxLat = municipio?.bbox ? municipio.bbox.maxLat + 0.15 : -24.7;
	const minLon = municipio?.bbox ? municipio.bbox.minLon - 0.15 : -51.0;
	const maxLon = municipio?.bbox ? municipio.bbox.maxLon + 0.15 : -50.2;
	const sedeLat = municipio?.lat ?? -25.0244;
	const sedeLon = municipio?.lon ?? -50.5847;
	const latValida =
		typeof ponto?.lat === "number" &&
		Number.isFinite(ponto.lat) &&
		ponto.lat >= minLat &&
		ponto.lat <= maxLat;
	const lonValida =
		typeof ponto?.lon === "number" &&
		Number.isFinite(ponto.lon) &&
		ponto.lon >= minLon &&
		ponto.lon <= maxLon;
	const refLat = latValida ? (ponto!.lat as number) : sedeLat;
	const refLon = lonValida ? (ponto!.lon as number) : sedeLon;

	const nc = state?.nowcast ?? null;
	const lastNcFrame = nc?.frames?.length
		? nc.frames[nc.frames.length - 1]
		: null;
	const rawNcTime = lastNcFrame?.time ?? null;
	const lastNcMs =
		rawNcTime != null ? (rawNcTime < 1e12 ? rawNcTime * 1000 : rawNcTime) : null;
	const past = state?.radar?.radar?.past ?? [];
	const lastPastRaw = past.length ? past[past.length - 1].time : null;
	const lastPastMs =
		lastPastRaw != null
			? lastPastRaw < 1e12
				? lastPastRaw * 1000
				: lastPastRaw
			: null;
	const radarFrameTs = lastNcMs ?? lastPastMs ?? null;
	const radarDefasagemMin =
		radarFrameTs != null
			? Math.max(0, Math.round((agoraMs - radarFrameTs) / 60_000))
			: null;

	// Se o quadro de radar estiver muito velho (>45 min), não afirma 0 dBZ local
	const radarFresco = radarDefasagemMin != null && radarDefasagemMin <= 45;
	let radarDbzLocal: number | null = radarFresco ? 0 : null;
	let radarDistNucleoKm: number | null = null;
	let radarTendencia: string | null = null;
	let radarOutflow = false;

	if (radarFresco && lastNcFrame) {
		for (const cell of lastNcFrame.cells ?? []) {
			const dKm = haversineRelatoKm(refLat, refLon, cell.lat, cell.lon);
			if (dKm <= 18 && (radarDbzLocal == null || cell.maxDbz > radarDbzLocal)) {
				radarDbzLocal = Math.round(cell.maxDbz * 10) / 10;
			}
		}
	}

	if (radarFresco && nc?.threats?.length) {
		let bestDist = Number.POSITIVE_INFINITY;
		let bestThreat: ThreatCell | null = null;
		for (const t of nc.threats) {
			const dKm = haversineRelatoKm(refLat, refLon, t.lat, t.lon);
			if (dKm < bestDist) {
				bestDist = dKm;
				bestThreat = t;
			}
		}
		if (bestThreat && Number.isFinite(bestDist)) {
			radarDistNucleoKm = Math.round(bestDist * 10) / 10;
			radarTendencia =
				bestThreat.tendencia ?? bestThreat.movement?.tendencia ?? null;
			radarOutflow = bestThreat.movement?.sinalDissipacaoOutflow === true;
			if (
				bestDist <= 18 &&
				(radarDbzLocal == null || bestThreat.maxDbz > radarDbzLocal)
			) {
				radarDbzLocal = Math.round(bestThreat.maxDbz * 10) / 10;
			}
		}
	}

	return {
		radarFrameTs,
		radarDefasagemMin,
		radarDbzLocal,
		radarDistNucleoKm,
		radarTendencia,
		radarOutflow,
		radarCenario: state?.diagnosticoTempestade?.cenario ?? null,
		capeJkg: state?.instabilidade?.cape ?? null,
		shear06Kmh: state?.instabilidade?.shear06Kmh ?? null,
		barlaventoAlerta: state?.barlavento?.alertaFrenteRajada === true,
	};
}

