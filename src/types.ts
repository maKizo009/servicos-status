import type { NowcastResult } from "./radar-analysis.js";

// Tipos de OPERADORA removidos em 22/09/2026 junto com o monitoramento de
// telefonia/ISP: OperatorName, OperatorConfig, ProbeStatus, ConnectivityResult,
// BgpResult, LocalSignalReport e CheckResult.

export type AlertLevel = "ok" | "warn" | "critical";

export interface LogEntry {
	level: "info" | "warn" | "error";
	message: string;
	timestamp: string;
	[key: string]: unknown;
}

// =================== COPEL ===================
export interface CopelOutage {
	idOcorrencia: string;
	numeroSequencial: string;
	municipio: string;
	bairro: string;
	ehProgramada: boolean;
	tipoPrincipal: string;
	tipoEvento: string;
	dataInicio: string;
	previsaoRestabelecimento: string | null;
	faixaDuracao: string;
	statusEquipe: string;
	qtdConsumidores: number;
	equipeId: string;
	/** Coordenadas geográficas publicadas pela Copel (mapa_poligonos_data). */
	latitude?: number | null;
	longitude?: number | null;
	/** Indica se há NDS / evento confirmado pela distribuidora. */
	temNds?: boolean;
}

/**
 * Resumo operacional publicado pelo painel RN 1.137 da Copel
 * (`mapa_poligonos_data.equipes` + `contingencia_copel`).
 */
export interface CopelOperationSummary {
	/** Equipes operacionais em campo atribuídas ao município monitorado. */
	equipesMunicipio: number;
	/** Códigos únicos das equipes em campo no município (ex.: PG152, PG403). */
	equipesCodigos: string[];
	/** Total de equipes em campo em toda a área de concessão (Paraná). */
	equipesParana: number;
	/** Média de equipes logadas nas últimas 24 h (Paraná). */
	mediaEquipes24h: number;
	/** Pico simultâneo de equipes nas últimas 24 h (Paraná). */
	picoEquipes24h: number;
	/** Estágio operacional do plano de contingência (Normal, Atenção, Alerta, Emergência). */
	estagioOperacao: string;
	/** Nível bruto da API contingencia_copel (branco, verde, amarelo, laranja, marrom). */
	nivelContingencia: string;
	/** Timestamp retornado por contingencia_copel (quando disponível). */
	atualizacaoContingencia?: string | null;
}

// =================== Sanepar ===================
export interface SaneparInterruption {
	cidade: string;
	bairro: string;
	inicio: string;
	fim: string;
	motivo: string;
	link: string;
}

// =================== Serviços de Utilidade ===================
export type ServiceSource = "Copel" | "Sanepar";
export type ServiceCategory = "utility";

export interface ServiceHealth {
	name: ServiceSource;
	category: ServiceCategory;
	status: "ok" | "warn" | "critical";
	details: string;
	timestamp: number;
	data?: Record<string, unknown>;
}

export interface UnifiedReport {
	generatedAt: number;
	overallStatus: "ok" | "warn" | "critical";
	services: ServiceHealth[];
	newEvents: {
		copel: CopelOutage[];
		sanepar: SaneparInterruption[];
	};
}

// =================== RainViewer & Clima ===================
export interface RainViewerFrame {
	time: number;
	path: string;
}

export interface WeatherRadarData {
	host: string;
	version: string;
	generated: number;
	radar: {
		past: RainViewerFrame[];
		nowcast: RainViewerFrame[];
	};
	satellite: {
		infrared: RainViewerFrame[];
	};
	status: "ok" | "degraded" | "down";
	lastSuccessTime: number;
	hasRegionalRain?: boolean;
	error?: string;
}

export interface WeatherBulletin {
	id?: number;
	bulletin: string;
	source:
		| "nvidia_nim"
		| "gemini"
		| "heuristic"
		| "nvidia_nim_vision"
		| "opencode_vision"
		| "openrouter"
		| "nvidia_nim";
	generatedAt: number;
}

export interface HourlyForecastPoint {
	time: string;
	tempC: number;
	rainProbabilityPct: number;
	precipitationMm: number;
}

/**
 * Nível de alerta de chuva derivado da Camada A (gates de relevância).
 * alert = iminente (≤80 km, ETA ≤120 min) | watch = vigilância (≤200 km,
 * ETA ≤360 min) | monitor = núcleos longe/afastando/estacionários |
 * none = radar limpo. O card COPEL só acende em "alert".
 */
export type RainAlertLevel = "alert" | "watch" | "monitor" | "none";

export interface WeatherState {
	municipio: string;
	tempC: number;
	condition: string;
	rainProbabilityPct: number;
	windKmh: number;
	humidityPct: number;
	hasRegionalRain: boolean;
	/**
	 * Severidade p/ PUSH — conceito DIFERENTE de `alertLevel` (relevância p/ o site).
	 * Regra do dono 21/09/2026: área de chuva moderada avisa no site, mas NÃO
	 * interrompe o celular. Push exige núcleo de tempestade (heavy/extreme) na
	 * zona de alerta; área e garoa ficam no amarelo do site.
	 */
	radarSevero?: boolean;
	/**
	 * A evidência severa se SUSTENTOU em ≥2 ciclos seguidos de radar
	 * (`avaliarPersistencia`, 29/09/2026)? É ESTA flag que autoriza o push e a
	 * laranja: núcleo severo de um ciclo só fica em vigilância no site.
	 */
	radarSeveroConfirmado?: boolean;
	/** Ciclos consecutivos que sustentam a evidência severa (1 = surgiu agora). */
	radarSeveroCiclos?: number;
	/** Tipo da entidade que dirigiu o alerta: área de chuva contínua ou núcleo. */
	radarKind?: "nucleo" | "area" | null;
	regionalRainAlert: string;
	/** Nível de alerta graduado (substitui o booleano na decisão de UI) */
	alertLevel?: RainAlertLevel;
	/**
	 * Distância do núcleo FORTE (heavy/extreme) mais PRÓXIMO de Ipiranga, em km.
	 * É o número que o card anuncia — não confundir com "mais ameaçador", que é
	 * outro critério (ordem de perigo/ETA).
	 */
	nearestThreatKm?: number | null;
	/**
	 * Veredito de movimento MEDIDO do núcleo forte mais próximo entre frames:
	 * `approaching` = vem para a região; `crossing` = passa de lado; `receding` =
	 * afastando. O texto só afirma "se aproximando" quando é `approaching`.
	 */
	nearestThreatApproach?: "approaching" | "receding" | "crossing" | null;
	hourlyForecast: HourlyForecastPoint[];
	/** Previsão horária do ambiente convectivo (CAPE, CIN, cisalhamento, ar seco em altitude). */
	instabilidade?: import("./convective-indices.js").InstabilidadeAtmosferica | null;
	/** Análise de tendência de topos no satélite GOES-19 IR (esfriando vs. aquecendo). */
	goesSatelite?: import("./convective-indices.js").GoesSatelliteAnalysis | null;
	/** Tendência de descargas elétricas no GOES-19 GLM (lightning jump vs. queda). */
	raiosGlm?: import("./convective-indices.js").GlmLightningAnalysis | null;
	/** Sentinela a barlavento (Guarapuava/Irati/Prudentópolis/Ivaí — rajadas, ΔT, ΔP). */
	barlavento?: import("./convective-indices.js").BarlaventoAnalysis | null;
	/** Diagnóstico consolidado de sustentação do núcleo vs. risco de frente de rajada. */
	diagnosticoTempestade?: import("./convective-indices.js").StormDiagnosis | null;
	/** Resumo público do histórico local de dissipação e relatos de moradores. */
	historicoDissipacao?: import("./convective-indices.js").HistoricoDissipacaoPublico | null;
	/**
	 * Resultado REAL do fetch do Open-Meteo (30/09/2026). O fallback de
	 * `fetchCurrentWeather` inventa temperatura padrão quando a API falha —
	 * sem esta flag o site mostrava dado fabricado como medido e nenhum
	 * monitor conseguia ver a falha (ver src/source-health.ts).
	 */
	fonteOpenMeteo?: { ok: boolean; erro: string | null } | null;
	radar: WeatherRadarData | null;
	bulletin: WeatherBulletin | null;
	/** Nowcast determinístico (Camada A) — núcleos + movimento do radar */
	nowcast?: NowcastResult | null;
	/** Boletim narrativo do nowcast (Camada B — VLM Gemini/NIM ou heurística) */
	nowcastBulletin?: {
		text: string;
		source:
			| "opencode_vision"
			| "gemini"
			| "nvidia_nim_vision"
			| "heuristic"
			| "openrouter"
			| "nvidia_nim";
		generatedAt: number;
	} | null;
	/** Chuva em tempo real dos pluviômetros CEMADEN de Ipiranga (fonte pública). */
	cemaden?: import("./cemaden.js").CemadenState | null;
	/**
	 * Solo sob demanda (feed do Sigma): rajada, queda de pressão e acumulado
	 * das cidades do corredor. Só é preenchido quando há núcleo de chuva perto
	 * de uma cidade — fora disso é null e o site deles não é consultado.
	 */
	soloCidades?: import("./sigma-feed.js").SoloCidade[] | null;
	/** Triangulação fluviométrica ANA — 3 sentinelas no Tibagi (sem estação dentro de Ipiranga). */
	hidro?: import("./ana-hidro.js").HidroState | null;
	/** Nosso alerta próprio: fusão determinística (CEMADEN+ECMWF+radar+hidro, oficiais como agravante). */
	alertaUnificado?: import("./alertas-oficiais.js").AlertaUnificado | null;
	/** Avisos oficiais crus (INMET/Defesa Civil) usados como agravante. */
	alertasOficiais?: import("./alertas-oficiais.js").AlertasOficiaisState | null;
	updatedAt: number;
}
