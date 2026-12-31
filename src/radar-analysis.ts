import { PNG } from "pngjs";
import { logger } from "./logger.js";
import type { RainViewerFrame } from "./types.js";
import { getDbClient } from "./db.js";

/**
 * Análise determinística de radar RainViewer (Camada A do nowcast).
 *
 * Pipeline:
 *  1. Baixa tiles PNG dos frames (t-20, t-10, agora)
 *  2. Decodifica PNG e classifica cada pixel pela paleta oficial
 *     "Universal Blue" (Rain) do RainViewer → dBZ aproximado
 *  3. Agrupa pixels por intensidade e calcula centroide de cada núcleo
 *  4. Converte centroide (px→lat/lon, Web Mercator) e rastreia o
 *     deslocamento entre frames → direção, velocidade e ETA
 *
 * Fonte da paleta: https://www.rainviewer.com/api/color-schemes.html
 * (coluna "Rain" do esquema Universal Blue, color=2)
 */

// ============ Paleta oficial Universal Blue (Rain) ============
// dBZ → RGBA. Coluna Universal Blue da tabela oficial CSV da RainViewer.
const PALETTE_RGBA = `
	00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000
	00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000
	00000000 00000000 00000000 00000000 00000000 00000000 63615914 66635a19
	69665c1e 6c685d24 6f6b5f29 726e612e 75706234 78736439 7c75653e 7f786744
	827b6949 857d6a4e 88806c54 8b826d59 8e856f5e 92887164 9e93756e aa9e7978
	b6a97e82 c2b4828c cec08796 d2c48ba0 d6c88faa dacc93b4 ded097be 88ddeeff
	6cd1ebff 51c5e8ff 36bae5ff 1baee2ff 00a3e0ff 009ad5ff 0091caff 0088bfff
	007fb4ff 0077aaff 0070a3ff 00699cff 006295ff 005b8eff 005588ff 005180ff
	004e78ff 004a70ff 004768ff ffee00ff ffe000ff ffd200ff ffc500ff ffb700ff
	ffaa00ff ff9f00ff ff9500ff ff8b00ff ff8100ff ff4400ff f23600ff e62800ff
	d91b00ff cd0d00ff c10000ff a80000ff 8f0000ff 760000ff 5d0000ff ffaaffff
	ff9fffff ff95ffff ff8bffff ff81ffff ff77ffff ff6cffff ff62ffff ff58ffff
	ff4effff ffffffff ffffffff ffffffff ffffffff ffffffff ffffffff ffffffff
	ffffffff ffffffff ffffffff 00ff00ff 00ff00ff 00ff00ff 00ff00ff 00ff00ff
	00ff00ff 00ff00ff 00ff00ff 00ff00ff 00ff00ff 00ff00ff 00ff00ff 00ff00ff
	00ff00ff 00ff00ff 00ff00ff 00ff00ff 00ff00ff 00ff00ff 00ff00ff 00ff00ff
`.trim().split(/\s+/);

const PALETTE = PALETTE_RGBA.map((hex, index) => ({
	dbz: index - 32,
	r: Number.parseInt(hex.slice(0, 2), 16),
	g: Number.parseInt(hex.slice(2, 4), 16),
	b: Number.parseInt(hex.slice(4, 6), 16),
	a: Number.parseInt(hex.slice(6, 8), 16),
}));

function rgbaKey(r: number, g: number, b: number, a: number): number {
	return (((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
}

const EXACT_PALETTE = new Map<number, { minDbz: number; maxDbz: number }>();
for (const entry of PALETTE) {
	const key = rgbaKey(entry.r, entry.g, entry.b, entry.a);
	const range = EXACT_PALETTE.get(key);
	if (range) range.maxDbz = entry.dbz;
	else EXACT_PALETTE.set(key, { minDbz: entry.dbz, maxDbz: entry.dbz });
}

/** Limiares de intensidade (dBZ) — padrão meteorológico comum */
export const INTENSITY_THRESHOLDS = {
	light: 5, //   5–19 dBZ: chuva fraca (âmbar/azul claro)
	moderate: 20, // 20–37 dBZ: chuva moderada (azul)
	heavy: 38, //   38–47 dBZ: chuva forte (amarelo/laranja)
	extreme: 48, //  48+ dBZ:  muito forte/temporal (vermelho/rosa)
} as const;

export type RainIntensity = "none" | "light" | "moderate" | "heavy" | "extreme";

export interface ClassifiedPixel {
	x: number;
	y: number;
	dbz: number;
	intensity: RainIntensity;
}

export interface RainCell {
	intensity: Exclude<RainIntensity, "none">;
	pixelCount: number;
	maxDbz: number;
	meanDbz: number;
	/** Centroide em pixels do tile (0-255) */
	centroidX: number;
	centroidY: number;
	/** Centroide geográfico (Web Mercator) */
	lat: number;
	lon: number;
	/** Vetor de movimento INDIVIDUAL do núcleo (associado entre frames), se houver */
	trackedMovement?: MovementVector | null;
	/** Em quantos frames consecutivos o núcleo aparece (1 = surgiu no último) */
	framesVivo?: number;
	/** Pixels do núcleo convectivo (≥ 38 dBZ) dentro desta célula/envelope */
	corePixelCount?: number;
	/** Pixels do envelope moderado (≥ 20 dBZ) que envolve este núcleo */
	envelopePixelCount?: number;
	/** Razão convectivo / envelope (0..1): queda indica transição para estratiforme/outflow */
	ratioConvectivo?: number;
}

/**
 * Núcleo avaliado contra um alvo (ex.: Ipiranga). Cada núcleo forte/extremo
 * recebe seu próprio veredicto — o sistema NÃO se limita ao mais intenso.
 */

/** Piso de tamanho p/ threat @256px (escala com a resolução no assess). */
export const THREAT_MIN_PIXELS_AT_256 = 12;

/**
 * Piso de tamanho para uma ÁREA DE CHUVA moderada (20–37 dBZ) contar como
 * entidade avaliada contra o alvo (@256px, escala com a resolução no assess).
 *
 * Por que existe (caso real 21/09/2026, 19:30): uma área de chuva moderada de
 * 4.504 px no tile 512 (~1.100 px @256, ~1.700 km²) estava a 113 km de
 * Ipiranga vindo a ~98 km/h — ETA ~69 min. O gate só olhava heavy/extreme,
 * então ela era invisível: o site dizia "nenhum núcleo por perto" e narrava um
 * núcleo de 279 px a 153 km. `verify-anel-radar.ts` mediu 10.554 px de chuva a
 * ≤80 km sendo IGNORADOS (0 px heavy/extreme). Chuva média continuada molha o
 * chão do mesmo jeito — e o monitor existe pra avisar disso.
 *
 * 250 px @256 ≈ 370 km² de chuva contínua (blob de ~22 km de diâmetro):
 * descarta respingo de garoa (33–90 px) e aceita área de chuva de verdade.
 */
export const MODERATE_AREA_MIN_PX_AT_256 = 250;

/**
 * Formata ETA para gente, não para robô (10/09/2026): ninguém pensa em
 * "337 minutos". <120 min → minutos; acima → horas ("~4h", "cerca de 6 horas").
 */
/**
 * Rótulos de intensidade usados no texto do alerta (mesma régua do boletim).
 */
const INTENSITY_LABEL: Record<string, string> = {
	none: "ausente",
	light: "fraca",
	moderate: "moderada",
	heavy: "forte",
	extreme: "muito forte (temporal)",
};

/**
 * Texto do alerta de chuva regional (Camada A → card do site).
 *
 * ÁREA (chuva contínua moderada) x NÚCLEO (tempestade) mudam o substantivo, o
 * emoji e a cauda — NUNCA o gate. A área avisa "chuva a caminho" e fala de
 * acumulados; o núcleo mantém o aviso de rede elétrica (COPEL). Antes desta
 * separação, uma área moderada recebia o texto de tempestade ("núcleo de chuva
 * forte"), o que é enganoso — pitfall do caso real de 21/09/2026.
 */
export function formatRainEntityAlert(opts: {
	level: "alert" | "watch";
	kind: "nucleo" | "area";
	intensity: Exclude<RainIntensity, "none">;
	distKm: number;
	approach: ThreatVerdict["approach"] | null;
	etaMin: number | null;
	/** Tendência de intensidade entre frames (enfraquecendo = pode dissipar) */
	tendencia?: "intensificando" | "estavel" | "enfraquecendo" | null;
	/** Núcleo sem outros núcleos fortes num raio de ISOLAMENTO_KM */
	isolado?: boolean;
	/** Em quantos frames o núcleo aparece (1 = surgiu agora) */
	framesVivo?: number | null;
}): string {
	const isArea = opts.kind === "area";
	const label = INTENSITY_LABEL[opts.intensity] ?? opts.intensity;
	const km = `~${Math.round(opts.distKm)} km`;
	const temEta = opts.approach === "approaching" && opts.etaMin != null;
	// Núcleo enfraquecendo no caminho: a previsão de chegada é honesta só com a
	// ressalva (observação do dono 27/09/2026: "é comum essas chuvas se dissipar
	// conforme chegam aqui"). Não é para tirar a chegada — é para não prometer.
	const dissipa = opts.tendencia === "enfraquecendo";
	// Perfil do núcleo (medido, não adjetivo solto): isolado = nenhum outro núcleo
	// forte em ISOLAMENTO_KM; recente = apareceu no frame mais novo (pulso curto).
	// Quando já está enfraquecendo, o perfil e a ressalva dizem a mesma coisa —
	// uma frase só, sem repetir "pode dissipar" duas vezes.
	const isolado = opts.isolado === true;
	const recente = opts.framesVivo === 1;
	// Uma frase por fato, sem repetir "pode dissipar" e SEM afirmar "recente"
	// quando o núcleo já vinha nos 3 frames (mentira pega ao vivo 28/09/2026 00:00:
	// núcleo com framesVivo=3 saiu como "recente no radar, pulso curto").
	const perfil = isolado
		? ` Núcleo isolado${
				recente ? " e recente no radar" : " (sem outros núcleos por perto)"
			}${
				dissipa
					? recente
						? " — pulso curto, pode dissipar antes de chegar."
						: " e enfraquecendo no caminho — pode dissipar antes de chegar."
					: "."
			}`
		: null;
	const ressalva = dissipa
		? " O núcleo está enfraquecendo no caminho — pode dissipar antes de chegar."
		: "";
	if (opts.level === "alert") {
		const eta = temEta
			? `, aproximando-se (chegada em ${fmtEta(opts.etaMin)})`
			: "";
		const rotulo = isArea
			? `🌧️ Área de chuva ${label}`
			: `🌩️ Núcleo de chuva ${label}`;
		const cauda = isArea
			? " Chuva a caminho — acompanhe os acumulados."
			: " Atenção a oscilações na rede elétrica (COPEL).";
		return `${rotulo} detectad${isArea ? "a" : "o"} a ${km} de Ipiranga${eta}.${perfil ?? (dissipa ? ressalva : cauda)}`;
	}
	const eta = temEta ? ` (chegada em ${fmtEta(opts.etaMin)})` : "";
	const rotulo = isArea
		? `área de chuva ${label}`
		: `núcleo de chuva ${label}`;
	// NÚCLEO em vigilância TAMBÉM avisa de trovoada/rede elétrica. Antes esse
	// aviso só existia no nível `alert` (iminente): um núcleo FORTE a 50–80 km,
	// passando de lado, saía como "sem alerta iminente" e SEM nenhuma menção a
	// raios — reclamação do dono em 29/09/2026 ("é bem estranho não ter um alerta
	// de chuva moderada/forte com raios e trovoadas e risco de oscilações na rede
	// elétrica"). Célula enfraquecendo não leva o aviso (o risco cai junto).
	// Área de chuva contínua continua sem ele: não é trovoada.
	const avisoTempestade =
		isArea || dissipa
			? ""
			: " Célula de tempestade: pode trazer raios, rajadas e oscilações na rede elétrica.";
	return `Vigilância: ${rotulo} detectad${isArea ? "a" : "o"} a ${km} de Ipiranga${eta}. Sem alerta iminente, acompanhe.${perfil ?? ressalva}${avisoTempestade}`;
}

export function fmtEta(etaMin: number | null | undefined): string {
	if (etaMin == null || !Number.isFinite(etaMin) || etaMin <= 0)
		return "tempo indeterminado";
	const m = Math.round(etaMin);
	if (m < 120) return `~${m} min`;
	const h = m / 60;
	if (h < 3) {
		const hh = Math.floor(h);
		const mm = Math.round((h - hh) * 60);
		return mm >= 10
			? `~${hh}h${mm}`
			: `cerca de ${hh} ${hh === 1 ? "hora" : "horas"}`;
	}
	return `cerca de ${Math.round(h)} horas`;
}
/**
 * Raio para considerar um núcleo ISOLADO (km): nenhum outro núcleo heavy/extreme
 * dentro dele. 30 km ≈ 2× o diâmetro de uma célula convectiva típica (10-15 km) —
 * mais perto que isso costuma ser o MESMO sistema, não vizinho.
 * Calibrável com série real; documentado aqui para não virar número mágico.
 */
export const ISOLAMENTO_KM = 30;

export interface ThreatCell extends RainCell {
	/** Distância haversine do núcleo até o alvo (km) */
	distToTargetKm: number;
	/** Quantos OUTROS núcleos heavy/extreme existem num raio de ISOLAMENTO_KM */
	vizinhosFortes?: number;
	/** Núcleo sem vizinho forte por perto = pulso convectivo isolado */
	isolado?: boolean;
	/** Movimento individual do núcleo (pode ser null se não associável) */
	movement: MovementVector | null;
	/** Tendência de intensidade entre frames (do movimento associado) */
	tendencia?: "intensificando" | "estavel" | "enfraquecendo" | null;
	/** Veredicto de ameaça determinístico (null se sem movimento confiável) */
	threat: ThreatVerdict | null;
	/**
	 * O que é: `nucleo` = torre de tempestade (heavy/extreme, piso 12 px);
	 * `area` = área de chuva contínua moderada (20–37 dBZ, piso
	 * MODERATE_AREA_MIN_PX_AT_256). Muda o TEXTO (área vs núcleo), não o gate:
	 * distância/ETA/direção valem igual para os dois.
	 */
	kind: "nucleo" | "area";
	/**
	 * Zona de relevância para o alvo (gates de distância/ETA — Camada A).
	 * alert = iminente (≤80 km, ETA ≤120 min) | watch = vigilância
	 * (≤200 km, ETA ≤360 min) | monitor = longe/afastando/estacionário.
	 * Núcleo extreme a <50 km SEMPRE é alert (fallback de falso negativo:
	 * célula que surge perto e se intensifica rápido, mesmo sem tracking).
	 */
	relevanceZone: "alert" | "watch" | "monitor";
}

/**
 * Núcleo mais PRÓXIMO com intensidade de chuva forte (heavy/extreme) — é a
 * distância que o card anuncia e que o leitor usa para decidir se sai de casa.
 *
 * `nowcast.threats` vem ordenado por PERIGO (aproximando com menor ETA
 * primeiro), não por distância: usar `threats[0]` fazia o card dizer "núcleo de
 * chuva forte a ~222 km" com um núcleo extreme a 74 km de Ipiranga (incidente ao
 * vivo 27/09/2026 — o cidadão viu chuva forte no mapa e a distância anunciada
 * era 4x maior). Sem nenhum forte, cai no mais próximo de qualquer intensidade.
 */
export function nearestStrongThreat(threats: ThreatCell[]): ThreatCell | null {
	if (!threats.length) return null;
	const porDist = (a: ThreatCell, b: ThreatCell) =>
		a.distToTargetKm - b.distToTargetKm;
	const fortes = threats.filter(
		(t) => t.intensity === "heavy" || t.intensity === "extreme",
	);
	const base = fortes.length ? fortes : threats;
	return base.slice().sort(porDist)[0] ?? null;
}

/**
 * NÚCLEO de tempestade (heavy/extreme) já na zona IMINENTE — a evidência que
 * promove o alerta a laranja (interrompe o celular). Devolve a entidade MAIS
 * SEVERA primeiro (extreme antes de heavy) e, entre iguais, a mais próxima.
 *
 * A zona de alerta pode conter MAIS DE UMA entidade e `threats` vem ordenado por
 * ETA: pegar a primeira (`threats.find(zona === "alert")`) devolvia a ÁREA de
 * chuva moderada que chega antes e o alerta saía AMARELO com um núcleo extreme a
 * 66,7 km, ETA 94 min, maxDbz 58 chegando (incidente ao vivo 27/09/2026 —
 * questionado pelo dono: "isso aí já é alerta laranja, parece núcleo forte").
 */
export function nucleoSeveroIminente(threats: ThreatCell[]): ThreatCell | null {
	const iminentes = threats.filter(
		(t) =>
			t.relevanceZone === "alert" &&
			t.kind === "nucleo" &&
			(t.intensity === "heavy" || t.intensity === "extreme"),
	);
	if (!iminentes.length) return null;
	const peso = (t: ThreatCell) => (t.intensity === "extreme" ? 0 : 1);
	return iminentes.sort(
		(a, b) => peso(a) - peso(b) || a.distToTargetKm - b.distToTargetKm,
	)[0];
}

/**
 * Piso de dBZ a partir do qual um núcleo da faixa "forte" (heavy) é forte o
 * bastante para interromper o celular SEM depender da tendência. "Forte" começa
 * em 38 dBZ, mas 38–42 é a metade fraca da faixa: um núcleo ali, ainda por cima
 * ENFRAQUECENDO, é o caso que promoveu laranja por um único ciclo em 29/09/2026
 * (38 dBZ, 43 → 38 dBZ no ciclo anterior, isolado, a 64 km).
 */
export const PISO_FORTE_CONFIRMADO_DBZ = 43;

/**
 * Tamanho mínimo (px @256) para um núcleo PERTO do alvo interromper o
 * celular (laranja/push). Abaixo disto é chuva pontual/isolada — pode até
 * passar perto, mas não justifica acordar ninguém.
 *
 * Caso real 01/10/2026 (pedido do dono): núcleo de 222 px @512 (= 55 px
 * @256, ~20 km² — "não dá nem um pixel no radar do Simepar") disparou
 * laranja a 31 km. No MESMO frame, núcleos de verdade tinham 1.633 a
 * 18.869 px. O piso antigo (12 px @256) só descartava microborrão.
 *
 * Escala com a resolução no assessAllThreats. Calibrável: se um temporal
 * real pequeno passar batido, baixar — mas o padrão aqui é NÃO acordar
 * gente por chuva pontual.
 */
export const NUCLEO_MIN_PX_PRA_ALERTA_AT_256 = 150;

export interface VereditoNucleoSevero {
	cell: ThreatCell;
	/** Pode promover laranja/push (piso de intensidade OU tendência sustentando) */
	severo: boolean;
	/** Emergência local (extremo ≤ NUCLEO_EMERGENCIA_KM): não espera confirmação */
	imediato: boolean;
	motivo:
		| "emergencia_proxima"
		| "extreme"
		| "intensidade_confirmada"
		| "tendencia_ok"
		| "piso_enfraquecendo"
		| "piso_sem_tendencia";
}

/**
 * Decide se o núcleo iminente merece INTERROMPER o celular (laranja/push),
 * aplicando o piso de intensidade e a tendência — coisa que o gate de
 * zona/tipo (`nucleoSeveroIminente`) não olhava.
 *
 * Regra: promove se
 *  - é EXTREMO (48+ dBZ), ou
 *  - é FORTE com ≥ PISO_FORTE_CONFIRMADO_DBZ (43), ou
 *  - é FORTE na metade fraca da faixa (38–42) mas está `estavel`/`intensificando`.
 * Núcleo na metade fraca ENFRAQUECENDO (ou sem tendência medida) fica no amarelo.
 *
 * Isto NÃO substitui a confirmação entre ciclos (`avaliarPersistencia`): as duas
 * barreiras são complementares — o piso olha o ciclo, a persistência olha a série.
 */
export function avaliarNucleoSevero(
	threats: ThreatCell[],
	tileSize = 256,
): VereditoNucleoSevero | null {
	const cell = nucleoSeveroIminente(threats);
	if (!cell) return null;
	// Núcleo PONTUAL (chuva de poucos km²) não interrompe o celular, mesmo
	// sendo heavy e estando perto. Vira vigilância — o card continua mostrando.
	const minPxAlerta = Math.max(
		NUCLEO_MIN_PX_PRA_ALERTA_AT_256,
		Math.round(NUCLEO_MIN_PX_PRA_ALERTA_AT_256 * (tileSize / 256) ** 2),
	);
	if (cell.intensity !== "extreme" && cell.pixelCount < minPxAlerta) {
		return {
			cell,
			severo: false,
			imediato: false,
			motivo: "piso_sem_tendencia",
		};
	}
	const tendencia = cell.tendencia ?? cell.movement?.tendencia ?? null;
	const imediato =
		cell.intensity === "extreme" && cell.distToTargetKm <= NUCLEO_EMERGENCIA_KM;
	if (imediato)
		return { cell, severo: true, imediato: true, motivo: "emergencia_proxima" };
	if (cell.intensity === "extreme")
		return { cell, severo: true, imediato: false, motivo: "extreme" };
	if (cell.maxDbz >= PISO_FORTE_CONFIRMADO_DBZ)
		return { cell, severo: true, imediato: false, motivo: "intensidade_confirmada" };
	if (tendencia === "estavel" || tendencia === "intensificando")
		return { cell, severo: true, imediato: false, motivo: "tendencia_ok" };
	return {
		cell,
		severo: false,
		imediato: false,
		motivo: tendencia === "enfraquecendo" ? "piso_enfraquecendo" : "piso_sem_tendencia",
	};
}

/**
 * Zonas de relevância (raios e ETAs máximos). Configuráveis aqui —
 * valores baseados no incidente real 2026-08-12 (núcleo a 336 km/ETA 488 min
 * NÃO deve acender alerta).
 */
export const RELEVANCE_ZONES = {
	/** Iminente: ≤80 km e ETA ≤120 min → "Alerta" (card COPEL ativo) */
	alert: { maxKm: 80, maxEtaMin: 120 },
	/** Vigilância: ≤200 km e ETA ≤360 min → "Vigilância" (sem card de alerta) */
	watch: { maxKm: 200, maxEtaMin: 360 },
	/**
	 * Teto absoluto de relevância: além disto é SEMPRE monitor, mesmo
	 * aproximando. Núcleo a 556 km "chegando" em 50 h não é ameaça de
	 * nowcast — é ruído que vira boletim bizarro (regra do Dave 21/09/2026).
	 */
	maxRelevantKm: 250,
	/** Núcleo extreme dentro deste raio SEMPRE gera alerta (fallback segurança) */
	extremeFallbackKm: 50,
	/**
	 * Chuva FORTE já perto vira VIGILÂNCIA (amarelo) mesmo SEM aproximação
	 * confirmada: `extreme` até este raio e `heavy` até a metade dele. Incidente
	 * ao vivo 27/09/2026: extreme a 74 km passando de lado saía como `monitor`
	 * (nenhum alerta, nenhum push) e o card ainda anunciava um núcleo a 222 km.
	 * Não é ALERTA (não afirmamos que vem) — é o amarelo de vigilância.
	 */
	nearStrongKm: 80,
} as const;

/**
 * Raio da emergência local: núcleo EXTREMO já dentro disto NÃO espera
 * confirmação entre ciclos (não faz sentido "esperar 10 min para confirmar" com a
 * tempestade em cima da cidade). Mesmo valor do fallback de segurança de zona.
 */
export const NUCLEO_EMERGENCIA_KM = RELEVANCE_ZONES.extremeFallbackKm;

/**
 * Classifica a zona de relevância de um núcleo em relação ao alvo.
 * Regras (proporcionais ao perigo real, não à intensidade bruta):
 *  - approaching + ETA ≤ 120 min + dist ≤ 80 km → alert
 *  - approaching + ETA ≤ 360 min + dist ≤ 200 km → watch
 *  - extreme a <50 km → alert mesmo sem movimento confiável
 *  - extreme ≤80 km / heavy ≤40 km → watch (vigilância por proximidade)
 *  - crossing/receding/estacionário/longe → monitor (sem risco iminente)
 */
export function classifyRelevanceZone(
	distKm: number,
	approach: ThreatVerdict["approach"] | null,
	etaMin: number | null,
	intensity: RainCell["intensity"],
	speedKmh: number | null,
): "alert" | "watch" | "monitor" {
	// Teto absoluto: além de maxRelevantKm é SEMPRE monitor (nem alerta nem
	// vigilância), mesmo com veredito "approaching". A 556 km/11 km/h o ETA
	// seria de 50 h — não é horizonte de nowcast.
	if (distKm > RELEVANCE_ZONES.maxRelevantKm) return "monitor";
	// Chuva FORTE já perto: VIGILÂNCIA (amarelo) mesmo com veredito de
	// crossing/receding ou sem tracking. A regra acima continua valendo para o
	// ALERTA (nunca afirmamos que vem sem aproximação medida) — mas núcleo
	// extreme/heavy a poucos km de Ipiranga não pode sair como "monitor".
	// EXCEÇÃO preservada (incidente 2026-08-12): núcleo medido AFASTANDO fica
	// monitor — a doutrina "receding nunca alerta" não é tocada aqui.
	const vigilanciaPorProximidade =
		approach !== "receding" &&
		((intensity === "extreme" && distKm <= RELEVANCE_ZONES.nearStrongKm) ||
			(intensity === "heavy" && distKm <= RELEVANCE_ZONES.nearStrongKm / 2));
	// Movimento confiável MEDIDO entre frames (>2 km/h com veredito) manda:
	// receding/crossing nunca é alerta, mesmo extreme a 30 km (está indo
	// embora). approaching usa as zonas de distância/ETA.
	const hasReliableMovement =
		speedKmh != null && speedKmh > 2 && approach != null;
	if (hasReliableMovement) {
		if (approach === "approaching" && etaMin != null) {
			if (
				distKm <= RELEVANCE_ZONES.alert.maxKm &&
				etaMin <= RELEVANCE_ZONES.alert.maxEtaMin
			) {
				return "alert";
			}
			if (
				distKm <= RELEVANCE_ZONES.watch.maxKm &&
				etaMin <= RELEVANCE_ZONES.watch.maxEtaMin
			) {
				return "watch";
			}
		}
		return vigilanciaPorProximidade ? "watch" : "monitor";
	}
	// Fallback de segurança (SEM movimento confiável): núcleo extreme MUITO
	// perto pode ter surgido e se intensificado entre frames sem tracking —
	// alerta preventivo, não espera o ETA.
	if (distKm <= RELEVANCE_ZONES.extremeFallbackKm && intensity === "extreme") {
		return "alert";
	}
	return vigilanciaPorProximidade ? "watch" : "monitor";
}

export interface FrameAnalysis {
	/** Timestamp epoch (ms) do frame */
	time: number;
	cells: RainCell[];
	/** dBZ máximo encontrado no tile */
	maxDbz: number;
	/** Fração do tile com precipitação (0-1) */
	coverage: number;
}

export interface MovementVector {
	/** Direção de deslocamento em graus (0=N, 90=L, 180=S, 270=O) */
	directionDeg: number;
	/** Velocidade em km/h */
	speedKmh: number;
	/** Intervalo entre os dois frames em minutos */
	intervalMin: number;
	/** Deslocamento em pixels do tile */
	dxPx: number;
	dyPx: number;
	/** Centroide de origem (frame mais antigo) */
	fromLat: number;
	fromLon: number;
	toLat: number;
	toLon: number;
	/** Rumo confirmado no par anterior (consistente dentro de 120°) */
	confirmed?: boolean;
	/** Rumo INVERTIDO entre pares consecutivos → vetor descartado */
	reversal?: boolean;
	/** Rumo medido no par anterior (para auditoria da inversão) */
	previousDirectionDeg?: number;
	/** maxDbz do núcleo no frame ANTERIOR (par associado) */
	dbzAnterior?: number | null;
	/** maxDbz(agora) − maxDbz(anterior): negativo = enfraquecendo no caminho */
	deltaDbz?: number | null;
	/**
	 * Tendência de intensidade entre frames. O dono observou (27/09/2026) que é
	 * comum o núcleo se dissipar ao chegar em Ipiranga — sem isto o card prometia
	 * "chegando em ~90 min" e o núcleo morria no caminho, sem aviso.
	 */
	tendencia?: "intensificando" | "estavel" | "enfraquecendo" | null;
	/** ΔdBZ acumulado na janela rastreada (até 6 frames / ~50 min) */
	deltaDbzJanela?: number | null;
	/** Variação percentual de área do núcleo na janela rastreada (%): negativo = encolhendo */
	deltaAreaPct?: number | null;
	/** Variação percentual do envelope estratiforme (≥ 20 dBZ) na janela rastreada (%) */
	deltaEnvelopePct?: number | null;
	/**
	 * Assinatura de dissipação com frente de rajada (outflow):
	 * núcleo convectivo encolhendo/enfraquecendo enquanto o envelope estratiforme se expande ou persiste.
	 */
	sinalDissipacaoOutflow?: boolean;
	/** Quantos pares consecutivos sustentam a cadeia rastreada */
	paresRastreados?: number;
}

// ============ Classificação de pixel ============

/**
 * Decodifica pixels exatos da paleta e aproxima cores interpoladas por RGBA.
 * Alpha baixo (<40) = sem dados.
 */
export function classifyPixel(
	r: number,
	g: number,
	b: number,
	a: number,
): ClassifiedPixel | null {
	if (a < 40) return null;
	const exact = EXACT_PALETTE.get(rgbaKey(r, g, b, a));
	let dbz = exact ? Math.round((exact.minDbz + exact.maxDbz) / 2) : null;
	if (dbz == null) {
		let best: (typeof PALETTE)[number] | null = null;
		let bestDist = Infinity;
		for (const entry of PALETTE) {
			const dr = r - entry.r;
			const dg = g - entry.g;
			const db = b - entry.b;
			const da = a - entry.a;
			const dist = dr * dr + dg * dg + db * db + da * da;
			if (dist < bestDist) {
				bestDist = dist;
				best = entry;
			}
		}
		dbz = best?.dbz ?? -32;
	}
	if (dbz < INTENSITY_THRESHOLDS.light) {
		// dBZ < 5 = chuva desprezível; conta como none
		return { x: 0, y: 0, dbz, intensity: "none" };
	}
	return { x: 0, y: 0, dbz, intensity: intensityFromDbz(dbz) };
}

export function intensityFromDbz(dbz: number): RainIntensity {
	if (dbz < INTENSITY_THRESHOLDS.light) return "none";
	if (dbz < INTENSITY_THRESHOLDS.moderate) return "light";
	if (dbz < INTENSITY_THRESHOLDS.heavy) return "moderate";
	if (dbz < INTENSITY_THRESHOLDS.extreme) return "heavy";
	return "extreme";
}

// ============ Decodificação de tile ============

export interface TileBounds {
	z: number;
	x: number;
	y: number;
}

/** Grid retangular de tiles no mesmo zoom (ex.: 4x4 de z=9 = área de 1 tile z=7). */
export interface TileGrid {
	z: number;
	xMin: number;
	yMin: number;
	xMax: number;
	yMax: number;
}

export type RegionSpec = TileBounds | TileGrid;

export interface NormalizedRegion {
	grid: TileGrid;
	/** Tile "pai" usado na conversão pixel→lat/lon (zoom do pai = z - log2(gridSize)) */
	parent: TileBounds;
	/** Lado do grid em tiles (1 para tile único, 4 para 4x4) */
	gridSize: number;
	width: number;
	height: number;
}

/** Normaliza RegionSpec (tile único ou grid) para um mosaico analisável. */
export function normalizeRegion(
	spec: RegionSpec,
	tileSize = 256,
): NormalizedRegion {
	if ("xMax" in spec) {
		const grid = spec as TileGrid;
		const gw = grid.xMax - grid.xMin + 1;
		const gh = grid.yMax - grid.yMin + 1;
		const gridSize = Math.max(gw, gh);
		const log2 = Math.round(Math.log2(gridSize));
		return {
			grid,
			parent: {
				z: grid.z - log2,
				x: Math.floor(grid.xMin / gridSize),
				y: Math.floor(grid.yMin / gridSize),
			},
			gridSize,
			width: gw * tileSize,
			height: gh * tileSize,
		};
	}
	const b = spec as TileBounds;
	return {
		grid: { z: b.z, xMin: b.x, yMin: b.y, xMax: b.x, yMax: b.y },
		parent: b,
		gridSize: 1,
		width: tileSize,
		height: tileSize,
	};
}

/** Baixa e decodifica um tile PNG, devolvendo pixels RGBA.
 *
 * tileSize 512 = 4x pixels (centroide/ETA mais estáveis). smooth=false pede
 * o tile CRU (sem interpolação): cor pura da paleta = dBZ exato na
 * classificação; o tile smoothed borra as bordas e infla os núcleos.
 * Formato RainViewer: /{size}/{z}/{x}/{y}/{color}/{smooth}_{snow}.png
 */
export async function fetchTile(
	host: string,
	framePath: string,
	bounds: TileBounds,
	tileSize = 256,
	smooth = true,
): Promise<{ data: Buffer; width: number; height: number }> {
	const url = `${host}${framePath}/${tileSize}/${bounds.z}/${bounds.x}/${bounds.y}/2/${smooth ? 1 : 0}_1.png`;
	const res = await fetch(url, {
		headers: {
			"User-Agent": "ServicosIpirangaStatus/1.0 (+https://ipiranga.pr.gov.br)",
		},
		signal: AbortSignal.timeout(8_000),
	});
	if (!res.ok) throw new Error(`Tile HTTP ${res.status}: ${url}`);
	const buf = Buffer.from(await res.arrayBuffer());
	const png = PNG.sync.read(buf);
	return { data: png.data, width: png.width, height: png.height };
}

/**
 * Baixa todos os tiles de um grid (mosaico) para um frame e monta
 * uma única imagem RGBA. Falhas de tiles individuais são toleradas
 * (o tile fica transparente) para não derrubar o frame inteiro.
 */
export async function fetchTileGrid(
	host: string,
	framePath: string,
	norm: NormalizedRegion,
	tileSize = 256,
	smooth = true,
): Promise<{ data: Buffer; width: number; height: number; complete: boolean }> {
	const { grid, width, height } = norm;
	const composite = new PNG({ width, height });
	let complete = true;

	const tasks: Promise<void>[] = [];
	for (let ty = grid.yMin; ty <= grid.yMax; ty++) {
		for (let tx = grid.xMin; tx <= grid.xMax; tx++) {
			tasks.push(
				(async () => {
					try {
						const tile = await fetchTile(
							host,
							framePath,
							{
								z: grid.z,
								x: tx,
								y: ty,
							},
							tileSize,
							smooth,
						);
					const dstX = (tx - grid.xMin) * tileSize;
						const dstY = (ty - grid.yMin) * tileSize;
						/* Copia por LINHA (04/10/2026): antes era pixel a pixel
						   (4.2M×3 de CPU medidos); set() move a faixa de uma vez. */
						const stride = tileSize * 4;
						for (let y = 0; y < tileSize; y++) {
							const srcOff = y * stride;
							const dstOff = ((dstY + y) * width + dstX) * 4;
							tile.data.copy(
								composite.data as unknown as Buffer,
								dstOff,
								srcOff,
								srcOff + stride,
							);
						}
					} catch (err) {
						complete = false;
						logger.warn("TileGrid: tile falhou (mantido vazio)", {
							tile: `${grid.z}/${tx}/${ty}`,
							error: String(err),
						});
					}
				})(),
			);
		}
	}
	await Promise.all(tasks);
	return { data: composite.data, width, height, complete };
}

// ============ Análise de frame ============

/** Área mínima (px) para um componente ser considerado núcleo (descarta ruído). */
const MIN_CELL_PIXELS = 8;

/** Vizinhança 8 (inclui diagonais) para unir pixels do mesmo núcleo. */
const NEIGHBORS: ReadonlyArray<readonly [number, number]> = [
	[-1, -1],
	[0, -1],
	[1, -1],
	[-1, 0],
	[1, 0],
	[-1, 1],
	[0, 1],
	[1, 1],
];

/**
 * Analisa um tile/mosaico: SEGMENTA núcleos por componentes conexas
 * (flood-fill em pixels >= moderate) em vez de agrupar por nível de
 * intensidade. Cada núcleo geográfico separado vira uma RainCell com
 * centroide próprio — dois núcleos fortes distantes NÃO viram um
 * centroide médio (bug anterior que mascarava núcleos ameaçadores).
 *
 * Chuva leve (< moderate) é tratada como fundo: não vira núcleo próprio
 * (evita um "mar" de chuva fraca conectando tudo), mas conta na coverage.
 */
export function analyzeTile(
	pixels: { data: Buffer; width: number; height: number },
	bounds: TileBounds,
	gridSize = 1,
	tileSize = 256,
): FrameAnalysis {
	const { data, width, height } = pixels;
	const n = width * height;
	// Limiar de ruído escala com a resolução: 8 px @256 → 32 px @512.
	// (Sem isso, o tile 512 virava "temporal" por microborrão.)
	const minCellPixels = Math.max(
		MIN_CELL_PIXELS,
		Math.round(MIN_CELL_PIXELS * (tileSize / 256) ** 2),
	);

	// Classifica todos os pixels uma única vez (dBZ por pixel; -999 = sem dado)
	// FAST PATH (04/10/2026): o ciclo gasta ~2s de CPU aqui (medido). As duas
	// economias preservam a semântica EXATA do classifyPixel:
	//  1. alpha<40 checado inline antes da chamada (79% dos pixels num frame
	//     limpo; a função de 4.2M×3 chamadas custava mais que o trabalho);
	//  2. lookup exato da paleta primeiro — com smooth=false o tile vem com cor
	//     pura da paleta e o measured 2026-10-04 foi 0/855.678 miss; o fallback
	//     vizinho-mais-próximo só roda no caso raro (smooth=true/anti-alias).
	const dbzGrid = new Int16Array(n).fill(-999);
	let maxDbz = -100;
	let precipPixels = 0;
	for (let i = 0; i < n; i++) {
		const idx = i * 4;
		const a = data[idx + 3];
		if (a < 40) continue;
		const ex = EXACT_PALETTE.get(
			((data[idx] << 24) | (data[idx + 1] << 16) | (data[idx + 2] << 8) | a) >>> 0,
		);
		let dbz: number;
		if (ex) {
			dbz = Math.round((ex.minDbz + ex.maxDbz) / 2);
		} else {
			const cls = classifyPixel(data[idx], data[idx + 1], data[idx + 2], a);
			if (!cls) continue;
			dbz = cls.dbz;
		}
		if (dbz < INTENSITY_THRESHOLDS.light) continue; // dBZ<5 = desprezível
		dbzGrid[i] = dbz;
		precipPixels++;
		if (dbz > maxDbz) maxDbz = dbz;
	}

	// Flood-fill (BFS) sobre pixels >= moderate → componentes conexos.
	// Em linhas de instabilidade (como frentes com escudo estratiforme amplo de
	// 20–37 dBZ conectando vários núcleos ≥38 dBZ), fazemos uma segunda
	// segmentação nos pixels convectivos (≥38 dBZ) para que cada núcleo forte
	// mantenha seu próprio centroide e vetor — evitando que a cauda estratiforme
	// puxe o centroide para trás e mascare a aproximação real.
	const visited = new Uint8Array(n);
	const coreVisited = new Uint8Array(n);
	const cells: RainCell[] = [];
	const queue: number[] = [];
	const coreQueue: number[] = [];
	const compHeavyPixels: number[] = [];

	for (let start = 0; start < n; start++) {
		if (visited[start] || dbzGrid[start] < INTENSITY_THRESHOLDS.moderate) {
			continue;
		}
		// BFS a partir de `start`
		visited[start] = 1;
		queue.length = 0;
		compHeavyPixels.length = 0;
		queue.push(start);
		let count = 0;
		let sumDbz = 0;
		let sumX = 0;
		let sumY = 0;
		let cellMaxDbz = -100;
		while (queue.length > 0) {
			const p = queue.pop();
			if (p === undefined) break;
			const px = p % width;
			const py = (p / width) | 0;
			const dbz = dbzGrid[p];
			count++;
			sumDbz += dbz;
			sumX += px;
			sumY += py;
			if (dbz > cellMaxDbz) cellMaxDbz = dbz;
			if (dbz >= INTENSITY_THRESHOLDS.heavy) compHeavyPixels.push(p);
			for (const [dx, dy] of NEIGHBORS) {
				const nx = px + dx;
				const ny = py + dy;
				if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
				const np = ny * width + nx;
				if (visited[np] || dbzGrid[np] < INTENSITY_THRESHOLDS.moderate) {
					continue;
				}
				visited[np] = 1;
				queue.push(np);
			}
		}
		if (count < minCellPixels) continue;

		// Segmentação de sub-núcleos convectivos (≥ 38 dBZ) dentro do envelope moderado
		if (compHeavyPixels.length >= minCellPixels) {
			const subCores: Array<{
				corePx: number;
				sumDbz: number;
				sumX: number;
				sumY: number;
				maxDbz: number;
			}> = [];
			for (const hp of compHeavyPixels) {
				if (coreVisited[hp]) continue;
				coreVisited[hp] = 1;
				coreQueue.length = 0;
				coreQueue.push(hp);
				let corePx = 0;
				let cSumDbz = 0;
				let cSumX = 0;
				let cSumY = 0;
				let cMaxDbz = -100;
				while (coreQueue.length > 0) {
					const p = coreQueue.pop();
					if (p === undefined) break;
					const px = p % width;
					const py = (p / width) | 0;
					const dbz = dbzGrid[p];
					corePx++;
					cSumDbz += dbz;
					cSumX += px;
					cSumY += py;
					if (dbz > cMaxDbz) cMaxDbz = dbz;
					for (const [dx, dy] of NEIGHBORS) {
						const nx = px + dx;
						const ny = py + dy;
						if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
						const np = ny * width + nx;
						if (coreVisited[np] || dbzGrid[np] < INTENSITY_THRESHOLDS.heavy) {
							continue;
						}
						coreVisited[np] = 1;
						coreQueue.push(np);
					}
				}
				if (corePx >= minCellPixels) {
					subCores.push({
						corePx,
						sumDbz: cSumDbz,
						sumX: cSumX,
						sumY: cSumY,
						maxDbz: cMaxDbz,
					});
				}
			}

			// Se há múltiplos núcleos convectivos numa linha de instabilidade OU
			// um núcleo cercado por amplo escudo estratiforme (>2.5× o tamanho do núcleo),
			// emite cada núcleo convectivo separadamente com seu centroide real.
			if (
				subCores.length > 1 ||
				(subCores.length === 1 && count > subCores[0].corePx * 2.5)
			) {
				for (const sc of subCores) {
					const centroidX = sc.sumX / sc.corePx;
					const centroidY = sc.sumY / sc.corePx;
					const { lat, lon } = pixelToLatLon(
						bounds,
						(centroidX * 256) / width,
						(centroidY * 256) / height,
					);
					const intensity = intensityFromDbz(sc.maxDbz) as Exclude<
						RainIntensity,
						"none"
					>;
					cells.push({
						intensity,
						pixelCount: sc.corePx,
						corePixelCount: sc.corePx,
						envelopePixelCount: count,
						ratioConvectivo: Math.round((sc.corePx / count) * 1000) / 1000,
						maxDbz: sc.maxDbz,
						meanDbz: sc.sumDbz / sc.corePx,
						centroidX,
						centroidY,
						lat,
						lon,
					});
				}
				continue;
			}
		}

		const centroidX = sumX / count;
		const centroidY = sumY / count;
		// Mosaico tem width = tiles*tileSize px; o tile "pai" tem 256 px por
		// definição slippy — a conversão é exata para qualquer tileSize.
		const { lat, lon } = pixelToLatLon(
			bounds,
			(centroidX * 256) / width,
			(centroidY * 256) / height,
		);
		// Componente só contém pixels >= moderate (20 dBZ) → nunca "none"
		const intensity = intensityFromDbz(cellMaxDbz) as Exclude<
			RainIntensity,
			"none"
		>;
		cells.push({
			intensity,
			pixelCount: count,
			corePixelCount: compHeavyPixels.length,
			envelopePixelCount: count,
			ratioConvectivo:
				count > 0
					? Math.round((compHeavyPixels.length / count) * 1000) / 1000
					: 0,
			maxDbz: cellMaxDbz,
			meanDbz: sumDbz / count,
			centroidX,
			centroidY,
			lat,
			lon,
		});
	}

	// Ordena do mais intenso para o menos intenso (mantém cells[0] = mais intenso)
	cells.sort((a, b) => b.maxDbz - a.maxDbz);

	return {
		time: 0, // preenchido pelo caller
		cells,
		maxDbz: maxDbz > -100 ? maxDbz : -100,
		coverage: precipPixels / n,
	};
}

// ============ Web Mercator (pixel → lat/lon) ============

/**
 * Converte pixel (x,y dentro do tile) para lat/lon.
 * Tile slippy map: https://wiki.openstreetmap.org/wiki/Slippy_map_tilenames
 */
export function pixelToLatLon(
	bounds: TileBounds,
	px: number,
	py: number,
	tilePx = 256,
): { lat: number; lon: number } {
	const n = 2 ** bounds.z;
	const lonDeg = ((bounds.x + px / tilePx) / n) * 360 - 180;
	const latRad = Math.atan(
		Math.sinh(Math.PI * (1 - (2 * (bounds.y + py / tilePx)) / n)),
	);
	const latDeg = (latRad * 180) / Math.PI;
	return { lat: latDeg, lon: lonDeg };
}

// ============ Tracking de movimento ============

/** Distância haversine em km entre duas coordenadas */
export function haversineKm(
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
	return 2 * R * Math.asin(Math.sqrt(a));
}

// ============ Análise de ameaça (aproximação/afastamento) ============

/** Ponto de destino após percorrer distKm a partir de lat/lon no bearing (0=N). */
export function destinationPoint(
	lat: number,
	lon: number,
	bearingDeg: number,
	distKm: number,
): { lat: number; lon: number } {
	const R = 6371;
	const brg = (bearingDeg * Math.PI) / 180;
	const d = distKm / R;
	const lat1 = (lat * Math.PI) / 180;
	const lon1 = (lon * Math.PI) / 180;
	const lat2 = Math.asin(
		Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(brg),
	);
	const lon2 =
		lon1 +
		Math.atan2(
			Math.sin(brg) * Math.sin(d) * Math.cos(lat1),
			Math.cos(d) - Math.sin(lat1) * Math.sin(lat2),
		);
	return {
		lat: (lat2 * 180) / Math.PI,
		lon: (((lon2 * 180) / Math.PI + 540) % 360) - 180,
	};
}

/**
 * Veredicto de ameaça de um núcleo em movimento em relação a um alvo.
 *
 * Calcula a componente radial da velocidade do núcleo na direção do alvo:
 *   - approaching: a distância núcleo→alvo está DIMINUINDO (vem em direção)
 *   - receding: a distância está AUMENTANDO (está indo embora)
 *   - crossing: trajetória tangencial (passa de raspão, sem aproximar)
 *
 * Isto é a Camada A: o VLM NUNCA decide isso, apenas narra o veredicto.
 */
export interface ThreatVerdict {
	/** Bearing do núcleo visto do alvo (0=N, 90=L) */
	bearingFromTargetDeg: number;
	/** Componente radial da velocidade: <0 aproximando, >0 afastando (km/h) */
	radialKmh: number;
	/**
	 * Fração da velocidade que é radial (cos do ângulo entre rumo e bearing).
	 * −1 = vindo direto; 0 = tangencial puro. |valor| baixo = passa de lado.
	 */
	radialFraction: number;
	approach: "approaching" | "receding" | "crossing";
	/** ETA em minutos se approaching, senão null */
	etaMin: number | null;
	/** Rumo invertido entre pares consecutivos → veredito descartado */
	reversal?: boolean;
}

/**
 * Horizonte máximo de ETA (24 h). Acima disto o número não é previsão de
 * nowcast — é extrapolação sem significado (núcleo a centenas de km em
 * velocidade baixa). Regra do Dave 21/09/2026.
 */
export const ETA_MAX_MIN = 1440;

export function assessThreat(
	cellLat: number,
	cellLon: number,
	movement: { directionDeg: number; speedKmh: number; reversal?: boolean },
	targetLat: number,
	targetLon: number,
): ThreatVerdict {
	// Bearing do alvo → núcleo (direção em que o núcleo está, vista do alvo)
	const dLat = ((cellLat - targetLat) * Math.PI) / 180;
	const dLon = ((cellLon - targetLon) * Math.PI) / 180;
	const lat1 = (targetLat * Math.PI) / 180;
	const lat2 = (cellLat * Math.PI) / 180;
	const y = Math.sin(dLon) * Math.cos(lat2);
	const x =
		Math.cos(lat1) * Math.sin(lat2) -
		Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
	const bearingFromTargetDeg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;

	// Componente da velocidade do núcleo na direção do alvo.
	// cos(ângulo entre movimento e bearing) → +1 = na direção do alvo,
	// -1 = na direção oposta. Multiplicando pela velocidade:
	//   negativo = aproximando do alvo, positivo = afastando.
	const deltaDeg = movement.directionDeg - bearingFromTargetDeg;
	const cosDelta = Math.cos((deltaDeg * Math.PI) / 180);
	const radialKmh = movement.speedKmh * cosDelta;

	const distKm = haversineKm(cellLat, cellLon, targetLat, targetLon);

	// ⛔ GATE DE DIREÇÃO (regra do Dave 21/09/2026): "um núcleo que se move
	// em direção contrária é ruído". Um núcleo quase TANGENCIAL projeta
	// radial pequeno e negativo por acaso e virava "approaching" — caso
	// real: Guarujá/SP a 556 km, movimento 327° vs bearing 76° → 251° fora
	// do radial → radial −3,7 km/h de 11,4 (32% da velocidade) e o boletim
	// dizia que "podia chegar em Ipiranga". Só é aproximação se o rumo
	// aponta pro alvo dentro de ±60° (cos ≤ −0,5). Fora da janela é
	// crossing: passa de lado, não vem.
	const APROX_COS_MAX = -0.5; // ±60° do bearing do alvo
	if (movement.reversal) {
		// Rumo INVERTIDO entre pares consecutivos: associação espúria
		// (núcleo dissipou e outro surgiu perto). Nunca vira aproximação.
		return {
			bearingFromTargetDeg,
			radialKmh,
			radialFraction: cosDelta,
			approach: "crossing",
			etaMin: null,
			reversal: true,
		};
	}
	let approach: ThreatVerdict["approach"] = "crossing";
	if (radialKmh < -2 && cosDelta <= APROX_COS_MAX) approach = "approaching";
	else if (radialKmh > 2 && cosDelta >= -APROX_COS_MAX) approach = "receding";

	// ETA só faz sentido dentro do horizonte de nowcast: um núcleo a 556 km
	// a 11 km/h daria 50 h — isso não é ETA, é física de papel. Acima de
	// ETA_MAX_MIN o veredito perde o ETA e a zona cai pra monitor.
	let etaMin =
		approach === "approaching" && Math.abs(radialKmh) > 1
			? (distKm / Math.abs(radialKmh)) * 60
			: null;
	if (etaMin != null && etaMin > ETA_MAX_MIN) etaMin = null;

	return {
		bearingFromTargetDeg,
		radialKmh,
		radialFraction: cosDelta,
		approach,
		etaMin,
	};
}

/** Projeção da posição do núcleo em t minutos (extrapolação linear). */
export function projectCell(
	lat: number,
	lon: number,
	movement: { directionDeg: number; speedKmh: number },
	minutes: number,
): { lat: number; lon: number } {
	return destinationPoint(
		lat,
		lon,
		movement.directionDeg,
		(movement.speedKmh * minutes) / 60,
	);
}

/**
 * Associa núcleos entre dois frames por proximidade geográfica e calcula
 * o vetor de movimento INDIVIDUAL de cada núcleo do frame mais novo.
 * Núcleo sem par próximo (ou velocidade implausível) fica com null.
 */
export function associateMovements(
	older: FrameAnalysis,
	newer: FrameAnalysis,
	maxAssocKm = 80,
): void {
	// ASSOCIAÇÃO EXCLUSIVA (greedy por distância): cada núcleo do frame antigo
	// pareia com NO MÁXIMO um núcleo do frame novo. Com o vizinho-mais-próximo
	// solto, dois núcleos novos escolhiam o MESMO antigo: os dois saíam com o
	// mesmo fromLat/fromLon e vetor inventado (um deles marcado como reversão).
	// Ao vivo 27/09/2026: núcleo extreme a 51,8 km saía com direção 354° (norte)
	// partindo do mesmo ponto do vizinho, veredito "crossing" — o app dizia "sem
	// alerta iminente" com o temporal vindo de fato, e o dono leu o mapa certo.
	for (const cell of newer.cells) cell.trackedMovement = null;

	const pares: { cell: RainCell; oc: RainCell; d: number }[] = [];
	for (const cell of newer.cells) {
		for (const oc of older.cells) {
			const d = haversineKm(cell.lat, cell.lon, oc.lat, oc.lon);
			if (d <= maxAssocKm) pares.push({ cell, oc, d });
		}
	}
	pares.sort((a, b) => a.d - b.d);

	const antigosUsados = new Set<RainCell>();
	const novosResolvidos = new Set<RainCell>();
	for (const { cell, oc, d } of pares) {
		if (novosResolvidos.has(cell) || antigosUsados.has(oc)) continue;
		novosResolvidos.add(cell);
		antigosUsados.add(oc);
		const dLon = cell.lon - oc.lon;
		const dLat = cell.lat - oc.lat;
		const bearingRad = Math.atan2(dLon, dLat); // atan2(E, N)
		const directionDeg = ((bearingRad * 180) / Math.PI + 360) % 360;
		const intervalMin = (newer.time - older.time) / 60_000;
		const speedKmh = intervalMin > 0 ? (d / intervalMin) * 60 : 0;
		// Velocidade implausível (>150 km/h): associação espúria (núcleo
		// dissipou e outro surgiu perto). Não confiável → sem movimento.
		if (speedKmh > 150) continue;
		const deltaDbz = cell.maxDbz - oc.maxDbz;
		cell.trackedMovement = {
			directionDeg: Math.round(directionDeg),
			speedKmh: Math.round(speedKmh * 10) / 10,
			intervalMin,
			dxPx: Math.round(cell.centroidX - oc.centroidX),
			dyPx: Math.round(cell.centroidY - oc.centroidY),
			fromLat: oc.lat,
			fromLon: oc.lon,
			toLat: cell.lat,
			toLon: cell.lon,
			dbzAnterior: oc.maxDbz,
			deltaDbz: Math.round(deltaDbz * 10) / 10,
			tendencia: tendenciaIntensidade(deltaDbz),
		};
	}
}

/**
 * Tendência de intensidade do núcleo entre frames (Δ em dBZ por frame de 10 min):
 * ≥ +5 dBZ intensificando, ≤ −5 dBZ enfraquecendo, senão estável. Pura (testável).
 *
 * Limiar de ±5 dBZ é o que separa "está mudando" de "está oscilando": a
 * classificação de pixel por paleta já varia ±2 dBZ entre frames vizinhos.
 * Calibrar com série real antes de endurecer (nenhum número redondo chutado).
 */
export function tendenciaIntensidade(
	deltaDbz: number | null | undefined,
): "intensificando" | "estavel" | "enfraquecendo" | null {
	if (deltaDbz == null || !Number.isFinite(deltaDbz)) return null;
	if (deltaDbz >= 5) return "intensificando";
	if (deltaDbz <= -5) return "enfraquecendo";
	return "estavel";
}

/**
 * Quantos frames consecutivos o núcleo aparece (`framesVivo`): 1 = surgiu no
 * frame mais novo, 2 = já estava no anterior, 3 = nos três.
 *
 * É a medida honesta de "duração" disponível: o nowcast analisa 3 frames de
 * 10 min (30 min de histórico). Serve para dizer "núcleo recente no radar —
 * pulso curto" (pedido do dono 27/09/2026) sem inventar vida útil.
 * Usa a MESMA cadeia do markReversals: o núcleo do último frame guarda em
 * fromLat/fromLon de onde veio; o núcleo correspondente do frame do meio
 * carrega o movimento do par anterior.
 */
export function markDuracao(analyses: FrameAnalysis[]): void {
	const latest = analyses[analyses.length - 1];
	if (!latest) return;
	for (const cell of latest.cells) {
		const m1 = cell.trackedMovement;
		cell.framesVivo = 1;
		if (!m1 || analyses.length < 2) continue;

		// Caminha para trás por toda a cadeia de frames analisados (até 6 frames / ~50 min)
		const history: RainCell[] = [cell];
		let cur = cell;
		for (let idx = analyses.length - 2; idx >= 0; idx--) {
			const mv = cur.trackedMovement;
			if (!mv) break;
			const prev = analyses[idx].cells.find(
				(c) => haversineKm(c.lat, c.lon, mv.fromLat, mv.fromLon) < 1,
			);
			if (!prev) break;
			history.push(prev);
			cur = prev;
		}
		history.reverse(); // do mais antigo para o mais recente
		cell.framesVivo = history.length;

		if (history.length >= 2) {
			const oldest = history[0];
			const deltaDbzJanela =
				Math.round((cell.maxDbz - oldest.maxDbz) * 10) / 10;
			const oldestCore = oldest.corePixelCount || oldest.pixelCount;
			const newestCore = cell.corePixelCount || cell.pixelCount;
			const deltaAreaPct =
				oldestCore > 0
					? Math.round(((newestCore - oldestCore) / oldestCore) * 100)
					: null;
			const oldestEnv = oldest.envelopePixelCount || oldest.pixelCount;
			const newestEnv = cell.envelopePixelCount || cell.pixelCount;
			const deltaEnvelopePct =
				oldestEnv > 0
					? Math.round(((newestEnv - oldestEnv) / oldestEnv) * 100)
					: null;
			const deltaRatio =
				cell.ratioConvectivo != null && oldest.ratioConvectivo != null
					? cell.ratioConvectivo - oldest.ratioConvectivo
					: null;

			// Assinatura clássica de dissipação / frente de rajada (outflow):
			// núcleo convectivo encolhendo/enfraquecendo enquanto o escudo
			// estratiforme (≥ 20 dBZ) cresce ou persiste.
			const nucleoEncolhendo =
				(deltaAreaPct != null && deltaAreaPct <= -20 && deltaDbzJanela <= -2) ||
				deltaDbzJanela <= -5;
			const escudoExpandindo =
				(deltaEnvelopePct != null && deltaEnvelopePct >= 5) ||
				(deltaRatio != null && deltaRatio <= -0.08);
			const sinalDissipacaoOutflow = nucleoEncolhendo && escudoExpandindo;

			// Refina tendência na janela mais longa sem sobrescrever salto forte no último passo
			let tendencia = m1.tendencia ?? null;
			if (history.length >= 3 && tendencia === "estavel") {
				if (
					deltaDbzJanela <= -5 ||
					(deltaDbzJanela <= -3 && deltaAreaPct != null && deltaAreaPct <= -25)
				) {
					tendencia = "enfraquecendo";
				} else if (
					deltaDbzJanela >= 5 ||
					(deltaDbzJanela >= 3 && deltaAreaPct != null && deltaAreaPct >= 30)
				) {
					tendencia = "intensificando";
				}
			}

			// Suaviza vetor de deslocamento usando os últimos 2-3 passos quando consistentes
			// (reduz ruído de centroide em linhas de instabilidade de 10 em 10 min)
			let smoothedDir = m1.directionDeg;
			let smoothedSpeed = m1.speedKmh;
			if (!m1.reversal && history.length >= 3) {
				const spanStart = history[Math.max(0, history.length - 3)];
				const spanFrame = analyses[analyses.length - Math.min(3, history.length)];
				const dtMin = spanFrame ? (latest.time - spanFrame.time) / 60_000 : 0;
				const distSpan = haversineKm(spanStart.lat, spanStart.lon, cell.lat, cell.lon);
				const spanSpeed = dtMin > 0 ? (distSpan / dtMin) * 60 : 0;
				if (dtMin > 0 && spanSpeed <= 150) {
					const spanDir =
						((Math.atan2(cell.lon - spanStart.lon, cell.lat - spanStart.lat) *
							180) /
							Math.PI +
							360) %
						360;
					if (angleDeltaDeg(m1.directionDeg, spanDir) <= 75) {
						smoothedDir = Math.round(spanDir);
						smoothedSpeed = Math.round(spanSpeed * 10) / 10;
					}
				}
			}

			cell.trackedMovement = {
				...m1,
				directionDeg: smoothedDir,
				speedKmh: smoothedSpeed,
				tendencia,
				deltaDbzJanela,
				deltaAreaPct,
				deltaEnvelopePct,
				sinalDissipacaoOutflow,
				paresRastreados: history.length - 1,
			};
		}
	}
}

/** Diferença angular absoluta entre dois rumos (0..180°) */
function angleDeltaDeg(a: number, b: number): number {
	const d = Math.abs(a - b) % 360;
	return d > 180 ? 360 - d : d;
}

/**
 * Consistência de RUMO entre pares consecutivos (regra do Dave 21/09/2026):
 * "um núcleo que se move em direção contrária é ruído".
 *
 * Se o núcleo vinha andando pra um lado e no par seguinte aparece andando
 * pro lado oposto, a associação é espúria (o núcleo dissipou e outro surgiu
 * perto). Sem este gate o modelo lê a inversão como "o núcleo mudou de rumo
 * e está voltando pra Ipiranga" — o que é fisicamente impossível e gerava
 * boletim bizarro.
 *
 * Usa o encadeamento já existente: o núcleo do último frame guarda em
 * fromLat/fromLon de onde veio (frame do meio), e o núcleo correspondente do
 * frame do meio carrega o movimento do par anterior.
 */
export function markReversals(
	analyses: FrameAnalysis[],
	maxDeltaDeg = 120,
): void {
	const latest = analyses[analyses.length - 1];
	const mid = analyses[analyses.length - 2];
	if (!latest || !mid) return;
	for (const cell of latest.cells) {
		const m1 = cell.trackedMovement;
		if (!m1) continue;
		const prev = mid.cells.find(
			(c) => haversineKm(c.lat, c.lon, m1.fromLat, m1.fromLon) < 1,
		);
		const m2 = prev?.trackedMovement;
		if (!m2) {
			// Só apareceu no último par: sem histórico pra confirmar o rumo.
			cell.trackedMovement = { ...m1, confirmed: false };
			continue;
		}
		const delta = angleDeltaDeg(m1.directionDeg, m2.directionDeg);
		cell.trackedMovement =
			delta > maxDeltaDeg
				? { ...m1, reversal: true, previousDirectionDeg: m2.directionDeg }
				: { ...m1, confirmed: true, previousDirectionDeg: m2.directionDeg };
	}
}

/**
 * Avalia TODAS as entidades de chuva contra um alvo (ex.: Ipiranga):
 *  - NÚCLEO: torre de tempestade (heavy/extreme, piso 12 px @256).
 *  - ÁREA: chuva contínua moderada (20–37 dBZ, piso 250 px @256) — a chuva
 *    que molha o chão sem trovoada, que antes era invisível pro alerta.
 * Cada entidade recebe distância + veredicto de ameaça com seu movimento
 * individual. Ordena por perigo: aproximando (menor ETA) → mais próximo.
 */
export function assessAllThreats(
	cells: RainCell[],
	targetLat: number,
	targetLon: number,
	tileSize = 256,
): ThreatCell[] {
	// Anti-alucinação: microborrão (poucos px) NÃO vira threat mesmo com dBZ
	// alto — eco pequeno isolado é ruído/clutter, não tempestade.
	const minPx = Math.max(
		THREAT_MIN_PIXELS_AT_256,
		Math.round(THREAT_MIN_PIXELS_AT_256 * (tileSize / 256) ** 2),
	);
	// Piso das ÁREAS DE CHUVA (moderada): maior, porque garoa em área grande
	// é comum e não pode virar alerta. Escala com a resolução igual ao minPx.
	const minAreaPx = Math.max(
		MODERATE_AREA_MIN_PX_AT_256,
		Math.round(MODERATE_AREA_MIN_PX_AT_256 * (tileSize / 256) ** 2),
	);
	const ameacas = cells.filter((c) => {
		if (c.intensity === "heavy" || c.intensity === "extreme") {
			return c.pixelCount >= minPx;
		}
		// Área de chuva contínua: entra no MESMO gate (distância/ETA/direção)
		// do núcleo. Sem isto, chuva moderada chegando de área grande é
		// invisível pro alerta (caso real 21/09/2026).
		if (c.intensity === "moderate") return c.pixelCount >= minAreaPx;
		return false;
	});
	// Núcleos fortes do MESMO frame: servem para dizer se o núcleo é ISOLADO
	// (pedido do dono 27/09/2026: "mostrar que é um núcleo isolado, de duração
	// rápida"). Conta só vizinho com a mesma natureza de núcleo.
	const nucleosFortes = ameacas.filter((c) => c.intensity !== "moderate");
	return ameacas
		.map((c) => {
			const vizinhosFortes =
				c.intensity === "moderate"
					? 0
					: nucleosFortes.filter(
							(o) =>
								o !== c && haversineKm(c.lat, c.lon, o.lat, o.lon) <= ISOLAMENTO_KM,
						).length;
			const movement = c.trackedMovement ?? null;
			const threat = movement
				? assessThreat(c.lat, c.lon, movement, targetLat, targetLon)
				: null;
			const distToTargetKm = haversineKm(c.lat, c.lon, targetLat, targetLon);
			return {
				...c,
				kind: (c.intensity === "moderate" ? "area" : "nucleo") as
					| "area"
					| "nucleo",
				vizinhosFortes,
				isolado: vizinhosFortes === 0,
				distToTargetKm,
				movement,
				tendencia: movement?.tendencia ?? null,
				threat,
				// Gate de relevância (distância + ETA + direção): define se o
				// núcleo é iminente, vigilância ou apenas monitoramento.
				relevanceZone: classifyRelevanceZone(
					distToTargetKm,
					threat?.approach ?? null,
					threat?.etaMin ?? null,
					c.intensity,
					movement?.speedKmh ?? null,
				),
			};
		})
		.sort((a, b) => {
			const pa = a.threat?.approach === "approaching" ? 0 : 1;
			const pb = b.threat?.approach === "approaching" ? 0 : 1;
			if (pa !== pb) return pa - pb;
			if (
				a.threat?.approach === "approaching" &&
				b.threat?.approach === "approaching"
			) {
				return (a.threat.etaMin ?? Infinity) - (b.threat.etaMin ?? Infinity);
			}
			return a.distToTargetKm - b.distToTargetKm;
		});
}

// ============ Orquestração ============

export interface NowcastResult {
	analyzedAt: number;
	frames: FrameAnalysis[];
	/**
	 * Quantos frames a ANÁLISE usou. A saída HTTP manda só o último frame (o
	 * front não usa os outros) — sem isso a UI perderia o "N frames".
	 */
	framesTotal?: number;
	/** Vetor de movimento entre o frame mais antigo e o mais recente */
	movement: MovementVector | null;
	/** dBZ máximo observado no frame mais recente */
	currentMaxDbz: number;
	/** Intensidade dominante no frame mais recente */
	currentDominant: RainIntensity;
	/** Núcleo mais intenso (lat/lon) no frame mais recente */
	nearestCell: RainCell | null;
	/** TODOS os núcleos fortes/extremos avaliados contra Ipiranga (ordenados por perigo) */
	threats: ThreatCell[];
	/** Mensagem de erro em caso de falha */
	error?: string;
}

/**
 * Pipeline completo: baixa os N frames mais recentes (tiles da região),
 * analisa cada um (segmentação por componentes conexas), associa núcleos
 * entre frames (movimento individual) e avalia todos os núcleos fortes
 * contra o alvo. `target` opcional (lat/lon de Ipiranga); sem ele,
 * threats = [].
 */
export async function analyzeRadarNowcast(
	host: string,
	pastFrames: RainViewerFrame[],
	region: RegionSpec,
	frameCount = 3,
	target?: { lat: number; lon: number },
	tileSize = 256,
	smooth = false,
): Promise<NowcastResult> {
	// usa os últimos N frames (mais recentes)
	const frames = pastFrames.slice(-frameCount);
	const norm = normalizeRegion(region, tileSize);
	const analyses: FrameAnalysis[] = [];
	let db: Awaited<ReturnType<typeof getDbClient>> | null = null;
	const keys = frames.map((frame) => JSON.stringify(["v2", host, frame.path, frame.time, region, tileSize, smooth]));
	const cachedFrames = new Map<string, FrameAnalysis>();
	try {
		db = await getDbClient();
		if (keys.length) {
			const placeholders = keys.map(() => "?").join(",");
			const hits = await db.execute({ sql: `SELECT cache_key, payload FROM radar_frame_cache WHERE cache_key IN (${placeholders})`, args: keys });
			for (const row of hits.rows) {
				try { cachedFrames.set(String(row.cache_key), JSON.parse(String(row.payload)) as FrameAnalysis); } catch {}
			}
		}
	} catch { db = null; }
	let wroteFrame = false;

	for (const frame of frames) {
		try {
			// Versionar a chave sempre que a análise de pixels mudar.
				const key = keys[frames.indexOf(frame)];
				const cached = cachedFrames.get(key);
				if (cached && Array.isArray(cached.cells)) { analyses.push(cached); continue; }
			const mosaic = await fetchTileGrid(
				host,
				frame.path,
				norm,
				tileSize,
				smooth,
			);
			const analysis = analyzeTile(
				mosaic,
				norm.parent,
				norm.gridSize,
				tileSize,
			);
			analysis.time = frame.time * 1000;
			// Salvar antes de associateMovements, que modifica as células.
			if (db && mosaic.complete) {
				try {
						await db.execute({ sql: "INSERT OR REPLACE INTO radar_frame_cache (cache_key, payload, created_at) VALUES (?, ?, ?)", args: [key, JSON.stringify(analysis), Date.now()] });
						wroteFrame = true;
				} catch (err) { logger.warn("Falha ao salvar frame", { error: String(err) }); }
			}
			analyses.push(analysis);
		} catch (err) {
			logger.warn("Radar nowcast: mosaico do frame falhou", {
				path: frame.path,
				error: String(err),
			});
		}
	}
	if (db && wroteFrame) {
		try { await db.execute({ sql: "DELETE FROM radar_frame_cache WHERE created_at < ?", args: [Date.now() - 24 * 3600_000] }); }
		catch (err) { logger.warn("Limpeza do cache de frames falhou", { error: String(err) }); }
	}

	if (analyses.length === 0) {
		return {
			analyzedAt: Date.now(),
			frames: [],
			framesTotal: 0,
			movement: null,
			currentMaxDbz: -100,
			currentDominant: "none",
			nearestCell: null,
			threats: [],
		};
	}

	// Associa núcleos entre frames CONSECUTIVOS → movimento individual por núcleo
	for (let i = 1; i < analyses.length; i++) {
		associateMovements(analyses[i - 1], analyses[i]);
	}
	// Rumo invertido entre pares consecutivos = ruído → descarta o vetor
	// (antes virava "núcleo voltando pra Ipiranga", impossível).
	markReversals(analyses);
	// Idade do núcleo em frames e tendências na janela (ΔdBZ, ΔÁrea, outflow).
	markDuracao(analyses);

	const latest = analyses[analyses.length - 1];

	const dominant =
		latest.cells.find((c) => c.intensity !== "light")?.intensity ??
		latest.cells[0]?.intensity ??
		"none";

	// Avalia TODOS os núcleos fortes/extremos contra o alvo
	const threats =
		target && latest.cells.length > 0
			? assessAllThreats(latest.cells, target.lat, target.lon, tileSize)
			: [];

	// Movimento global: prioriza a ameaça relevante para Ipiranga (alert → watch
	// → aproximando → mais próxima com movimento), evitando exibir o vetor de um
	// núcleo distante ou de outro quadrante quando há linha avançando sobre a cidade.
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
		analyzedAt: Date.now(),
		frames: analyses,
		framesTotal: analyses.length,
		movement: globalMovement,
		currentMaxDbz: latest.maxDbz,
		currentDominant: dominant,
		nearestCell: nearestStrong ?? latest.cells[0] ?? null,
		threats,
	};
}
