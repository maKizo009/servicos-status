import { logger } from "../logger.js";
import { type EventTracker, makeHash } from "../state.js";
import type { CopelOperationSummary, CopelOutage } from "../types.js";

function normalizeString(str: string): string {
	return str
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toUpperCase()
		.replace(/['´`-]/g, "")
		.trim()
		.replace(/\s+/g, " ");
}

function parseCoord(val: unknown): number | null {
	if (val === null || val === undefined || val === "") return null;
	const n = Number(val);
	if (!Number.isFinite(n) || n === 0) return null;
	return n;
}

const ESTAGIO_POR_NIVEL: Record<string, string> = {
	branco: "Normal",
	verde: "Normal",
	normal: "Normal",
	amarelo: "Atenção",
	laranja: "Alerta",
	vermelho: "Normal",
	marrom: "Emergência",
};

interface RawCopelEquipe {
	cod_equipe?: string;
	municipio?: string;
	municipios?: string[];
	bsc?: string;
}

export interface CopelCheckResult {
	allOutages: CopelOutage[];
	newOutages: CopelOutage[];
	/**
	 * false = a consulta NÃO foi confirmada (HTTP != 200, corpo sem `ocorrencias`,
	 * JSON inválido, rede/timeout). Lista vazia com `consultaOk:false` significa
	 * "não sei", NUNCA "sem ocorrências" — o site já afirmava "Sem ocorrências"
	 * com a API da Copel fora do ar (falha silenciosa, relato do dono 28/09/2026).
	 */
	consultaOk: boolean;
	/** Dados operacionais adicionais do painel RN 1.137 (equipes e contingência). */
	operacao?: CopelOperationSummary;
}

function extrairEquipesMunicipio(
	equipesRaw: RawCopelEquipe[],
	ocorrenciasMunicipio: CopelOutage[],
	targetMunicipio: string,
): { equipesMunicipio: number; equipesCodigos: string[]; equipesParana: number } {
	const todasUnicas = new Set<string>();
	const munUnicas = new Set<string>();

	for (const eq of equipesRaw) {
		const cod = String(eq.cod_equipe ?? "").trim().toUpperCase();
		if (cod) todasUnicas.add(cod);

		const matchArray =
			Array.isArray(eq.municipios) &&
			eq.municipios.some((m) => normalizeString(String(m ?? "")) === targetMunicipio);
		const matchSingle = normalizeString(String(eq.municipio ?? "")) === targetMunicipio;

		if ((matchArray || matchSingle) && cod) {
			munUnicas.add(cod);
		}
	}

	// Fallback: se o array de equipes não trouxer mapeamento explícito, inclui
	// códigos de equipe ativos nas ocorrências do município.
	if (munUnicas.size === 0) {
		for (const oc of ocorrenciasMunicipio) {
			const rawEq = String(oc.equipeId || "").trim().toUpperCase();
			if (!rawEq || rawEq === "SEM_EQUIPE" || rawEq === "NONE") continue;
			for (const tok of rawEq.split(/[,;/\s]+/)) {
				const t = tok.trim();
				if (t) munUnicas.add(t);
			}
		}
	}

	return {
		equipesMunicipio: munUnicas.size,
		equipesCodigos: [...munUnicas].sort(),
		equipesParana: todasUnicas.size,
	};
}

export interface CopelParanaRaw {
	consultaOk: boolean;
	ocorrencias: Record<string, unknown>[];
	equipesRaw: RawCopelEquipe[];
	mediaEquipes24h: number;
	picoEquipes24h: number;
	nivelContingencia: string;
	estagioOperacao: string;
	atualizacaoContingencia: string | null;
}

/**
 * Busca o payload estadual da Copel (PR inteiro) 1 única vez.
 * Permite projetar N municípios em memória com 0 requisições extras.
 */
export async function fetchCopelParanaRaw(
	apiUrl: string,
	timeoutMs: number,
): Promise<CopelParanaRaw> {
	try {
		const contingenciaUrl = apiUrl.includes("/mapa_poligonos_data")
			? apiUrl.replace(/\/mapa_poligonos_data(?:\?.*)?$/, "/contingencia_copel")
			: null;

		const [resp, contResp] = await Promise.all([
			fetch(apiUrl, {
				signal: AbortSignal.timeout(timeoutMs),
				headers: { "User-Agent": "Mozilla/5.0" },
			}),
			contingenciaUrl
				? fetch(contingenciaUrl, {
						signal: AbortSignal.timeout(Math.min(timeoutMs, 8_000)),
						headers: { "User-Agent": "Mozilla/5.0" },
					}).catch(() => null)
				: Promise.resolve(null),
		]);

		if (!resp.ok) {
			logger.warn("COPEL API returned non-ok status", { status: resp.status });
			return {
				consultaOk: false,
				ocorrencias: [],
				equipesRaw: [],
				mediaEquipes24h: 0,
				picoEquipes24h: 0,
				nivelContingencia: "branco",
				estagioOperacao: "Normal",
				atualizacaoContingencia: null,
			};
		}

		const data = (await resp.json()) as {
			ocorrencias?: Record<string, unknown>[];
			equipes?: RawCopelEquipe[];
			media_equipes_24h?: number;
			pico_equipes_24h?: number;
		};
		// Corpo 200 SEM a chave `ocorrencias` não é "sem ocorrências": é resposta
		// quebrada (a API sempre manda a lista, mesmo vazia).
		if (!Array.isArray(data.ocorrencias)) {
			logger.warn("COPEL API: resposta sem lista de ocorrências");
			return {
				consultaOk: false,
				ocorrencias: [],
				equipesRaw: [],
				mediaEquipes24h: 0,
				picoEquipes24h: 0,
				nivelContingencia: "branco",
				estagioOperacao: "Normal",
				atualizacaoContingencia: null,
			};
		}

		let nivelContingencia = "branco";
		let estagioOperacao = "Normal";
		let atualizacaoContingencia: string | null = null;
		if (contResp && contResp.ok) {
			try {
				const contJson = (await contResp.json()) as {
					nivel?: string;
					atualizacao?: string;
				};
				if (contJson && typeof contJson.nivel === "string" && contJson.nivel.trim()) {
					nivelContingencia = contJson.nivel.trim().toLowerCase();
					estagioOperacao = ESTAGIO_POR_NIVEL[nivelContingencia] ?? "Normal";
				}
				if (contJson && typeof contJson.atualizacao === "string") {
					atualizacaoContingencia = contJson.atualizacao;
				}
			} catch {
				// Falha em contingencia_copel nunca compromete a consulta principal.
			}
		}

		return {
			consultaOk: true,
			ocorrencias: data.ocorrencias,
			equipesRaw: Array.isArray(data.equipes) ? data.equipes : [],
			mediaEquipes24h: Number(data.media_equipes_24h) || 0,
			picoEquipes24h: Number(data.pico_equipes_24h) || 0,
			nivelContingencia,
			estagioOperacao,
			atualizacaoContingencia,
		};
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error("Erro ao verificar COPEL", { error: msg });
		return {
			consultaOk: false,
			ocorrencias: [],
			equipesRaw: [],
			mediaEquipes24h: 0,
			picoEquipes24h: 0,
			nivelContingencia: "branco",
			estagioOperacao: "Normal",
			atualizacaoContingencia: null,
		};
	}
}

/** Projeta o payload estadual da Copel para um município específico. */
export async function extractCopelForMunicipio(
	raw: CopelParanaRaw,
	municipio: string,
	tracker: EventTracker,
): Promise<CopelCheckResult> {
	if (!raw.consultaOk) {
		return { allOutages: [], newOutages: [], consultaOk: false };
	}
	const allOutages: CopelOutage[] = [];
	const newOutages: CopelOutage[] = [];
	let operacao: CopelOperationSummary | undefined;

	const targetMunicipio = normalizeString(municipio);

	for (const oc of raw.ocorrencias) {
		const mun = normalizeString((oc.municipio as string) ?? "");
		if (mun !== targetMunicipio) continue;

		const lat = parseCoord(oc.latitude);
		const lon = parseCoord(oc.longitude);

		const outage: CopelOutage = {
			idOcorrencia: (oc.id_ocorrencia as string) ?? "",
			numeroSequencial: (oc.numero_sequencial as string) ?? "",
			municipio: (oc.municipio as string) ?? "",
			bairro: (oc.bairro as string) ?? "",
			ehProgramada: (oc.eh_programada as boolean) ?? false,
			tipoPrincipal: (oc.tipo_principal as string) ?? "",
			tipoEvento: (oc.tipo_evento as string) ?? "",
			dataInicio: (oc.data_inicio as string) ?? "",
			previsaoRestabelecimento:
				(oc.previsao_restabelecimento as string | null) ?? null,
			faixaDuracao: (oc.faixa_duracao as string) ?? "",
			statusEquipe: (oc.status_equipe as string) ?? "",
			qtdConsumidores: (oc.qtd_consumidores as number) ?? 0,
			equipeId: (oc.equipe_id as string) ?? "",
			...(lat !== null ? { latitude: lat } : {}),
			...(lon !== null ? { longitude: lon } : {}),
			...(typeof oc.tem_nds === "boolean" ? { temNds: oc.tem_nds } : {}),
		};

		allOutages.push(outage);
	}

	if (
		raw.equipesRaw.length > 0 ||
		raw.mediaEquipes24h > 0 ||
		raw.picoEquipes24h > 0 ||
		raw.atualizacaoContingencia !== null
	) {
		const eqInfo = extrairEquipesMunicipio(
			raw.equipesRaw,
			allOutages,
			targetMunicipio,
		);
		operacao = {
			...eqInfo,
			mediaEquipes24h: raw.mediaEquipes24h,
			picoEquipes24h: raw.picoEquipes24h,
			estagioOperacao: raw.estagioOperacao,
			nivelContingencia: raw.nivelContingencia,
			atualizacaoContingencia: raw.atualizacaoContingencia,
		};
	}

	// A Copel pode devolver várias linhas para a mesma ocorrência. Procura
	// primeiro qualquer chave antiga do grupo antes de migrar sua identidade.
	const grupos = new Map<string, CopelOutage[]>();
	for (const outage of allOutages) {
		if (!(outage.tipoPrincipal || "").toUpperCase().includes("INTERRUPCAO")) continue;
		const identidade = outage.idOcorrencia || outage.numeroSequencial;
		const hash = identidade
			? makeHash(identidade)
			: makeHash(outage.municipio, outage.bairro, outage.dataInicio);
		const grupo = grupos.get(hash) ?? [];
		grupo.push(outage);
		grupos.set(hash, grupo);
	}
	for (const [hash, grupo] of grupos) {
		const conhecida = tracker.isKnown("copel_id", hash) || grupo.some((outage) =>
			tracker.isKnown("copel", makeHash(outage.idOcorrencia, outage.numeroSequencial, outage.dataInicio, outage.bairro, String(outage.qtdConsumidores))),
		);
		if (!tracker.isKnown("copel_id", hash)) await tracker.markKnown("copel_id", hash);
		if (!conhecida && grupo[0]) {
			newOutages.push({
				...grupo[0],
				bairro: [...new Set(grupo.map((o) => o.bairro).filter(Boolean))].join(", "),
				qtdConsumidores: grupo.reduce((soma, o) => soma + (Number(o.qtdConsumidores) || 0), 0),
			});
		}
	}

	if (allOutages.length > 0) {
		logger.info("COPEL: ocorrências ativas encontradas", {
			total: allOutages.length,
			novas: newOutages.length,
			municipio,
		});
	}

	return {
		allOutages,
		newOutages,
		consultaOk: true,
		...(operacao ? { operacao } : {}),
	};
}

export async function checkCopel(
	apiUrl: string,
	municipio: string,
	timeoutMs: number,
	tracker: EventTracker,
): Promise<CopelCheckResult> {
	const raw = await fetchCopelParanaRaw(apiUrl, timeoutMs);
	return extractCopelForMunicipio(raw, municipio, tracker);
}
