/**
 * Cadastro agnóstico de municípios (banco Turso + seed inicial).
 *
 * Objetivo: desacoplar o Monitor de um município fixo ("Ipiranga").
 * Novos municípios (ex.: Imbituva, Ivaí, Castro, Prudentópolis) podem ser
 * adicionados apenas inserindo/editando uma linha na tabela `municipios` —
 * sem duplicar código de coleta, mapa, radar ou alertas.
 */
import { getDbClient } from "./db.js";
import { getBboxMunicipio } from "./geo-municipio.js";
import { logger } from "./logger.js";

export interface CemadenEstacaoConfig {
	id: number;
	rotulo: string;
	lat?: number;
	lon?: number;
}

export interface AnaEstacaoConfig {
	codigo: string;
	nome: string;
	rio: string;
	papel: string;
	municipio: string;
	disparaAlerta: boolean;
	atencaoCm?: number;
	alertaCm?: number;
	emergenciaCm?: number;
}

export interface LocalidadeMunicipio {
	nome: string;
	lat: number;
	lon: number;
	tier: 1 | 2;
	tipo: "sede" | "bairro" | "distrito" | "vila" | "rural";
}

export interface MunicipioBbox {
	minLat: number;
	maxLat: number;
	minLon: number;
	maxLon: number;
}

export type HidroModelo = "bitumirim_uvaia" | "ana_basico" | "nenhum";

export interface MunicipioConfig {
	slug: string;
	nome: string;
	uf: string;
	codigoIbge: string;
	lat: number;
	lon: number;
	bbox: MunicipioBbox;
	ativo: boolean;
	padrao: boolean;
	ordem: number;
	copelNome: string;
	copelTotalUcs: number;
	copelPushMinUcs: number;
	saneparNome: string;
	cemadenEstacoes: CemadenEstacaoConfig[];
	anaEstacoes: AnaEstacaoConfig[];
	hidroModelo: HidroModelo;
	localidadesUrl: string | null;
	localidades?: LocalidadeMunicipio[];
	estacaoReferencia?: string | null;
	atualizadoEm?: number;
}

export const MUNICIPIO_PADRAO_SLUG = "ipiranga";

/**
 * Seed inicial idempotente: Ipiranga (município original) e Ponta Grossa
 * (primeiro município da expansão regional dos Campos Gerais).
 */
export const MUNICIPIOS_SEED: MunicipioConfig[] = [
	{
		slug: "ipiranga",
		nome: "Ipiranga",
		uf: "PR",
		codigoIbge: "4110508",
		lat: -25.0244,
		lon: -50.5847,
		bbox: getBboxMunicipio("4110508") ?? {
			minLat: -25.25,
			maxLat: -24.78,
			minLon: -50.88,
			maxLon: -50.34,
		},
		ativo: true,
		padrao: true,
		ordem: 1,
		copelNome: "IPIRANGA",
		copelTotalUcs: 6017,
		copelPushMinUcs: 100,
		saneparNome: "Ipiranga",
		cemadenEstacoes: [
			{ id: 19035, rotulo: "Ipiranga (Centro)", lat: -25.0251, lon: -50.5818 },
			{ id: 19036, rotulo: "Ipiranga (São Brás)", lat: -24.92401, lon: -50.59779 },
		],
		anaEstacoes: [
			{
				codigo: "64444000",
				nome: "Uvaia",
				rio: "Tibagi",
				papel: "Montante — onda vindo do alto Tibagi em direção à foz",
				municipio: "Ponta Grossa",
				disparaAlerta: true,
			},
			{
				codigo: "64504210",
				nome: "Cebolão",
				rio: "Tibagi",
				papel: "Jusante distante (Londrina, ~180 km da foz) — confirma escoamento",
				municipio: "Londrina",
				disparaAlerta: false,
			},
			{
				codigo: "64507000",
				nome: "Jataizinho (UHE Capivara)",
				rio: "Tibagi",
				papel: "Jusante distante — confirma escoamento",
				municipio: "Jataizinho",
				disparaAlerta: false,
			},
		],
		hidroModelo: "bitumirim_uvaia",
		localidadesUrl: "/localidades-ipiranga.json",
		estacaoReferencia: "CEMADEN Ipiranga (Centro / São Brás) · ANA Uvaia (64444000)",
	},
	{
		slug: "ponta-grossa",
		nome: "Ponta Grossa",
		uf: "PR",
		codigoIbge: "4119905",
		lat: -25.0945,
		lon: -50.1633,
		bbox: getBboxMunicipio("4119905") ?? {
			minLat: -25.38,
			maxLat: -24.85,
			minLon: -50.48,
			maxLon: -49.78,
		},
		ativo: true,
		padrao: false,
		ordem: 2,
		copelNome: "PONTA GROSSA",
		// Censo 2022 IBGE: 156.341 domicílios + unidades comerciais/industriais/rurais (~175 mil UCs)
		copelTotalUcs: 175000,
		copelPushMinUcs: 500,
		saneparNome: "Ponta Grossa",
		// Sem pluviômetro CEMADEN ativo no feed uf=PR; descoberta automática por IBGE 4119905 se entrar no ar
		cemadenEstacoes: [],
		anaEstacoes: [
			{
				codigo: "64444000",
				nome: "Uvaia",
				rio: "Tibagi",
				papel: "Estação telemétrica no distrito de Uvaia (Rio Tibagi — Ponta Grossa)",
				municipio: "Ponta Grossa",
				disparaAlerta: true,
			},
		],
		hidroModelo: "ana_basico",
		localidadesUrl: "/localidades-ponta-grossa.json",
		estacaoReferencia: "ANA Uvaia (64444000) · INMET Castro (A819) · SIMEPAR Ponta Grossa",
	},
];

const CACHE_TTL_MS = 5 * 60_000;
let cacheMunicipios: { data: MunicipioConfig[]; loadedAt: number } | null = null;

export function normalizarSlugMunicipio(raw: unknown): string {
	return String(raw ?? "")
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60);
}

export function invalidarCacheMunicipios(): void {
	cacheMunicipios = null;
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== "string" || !raw.trim()) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function rowToMunicipio(row: Record<string, unknown>): MunicipioConfig {
	const codigoIbge = String(row.codigo_ibge ?? "");
	const bboxPadrao = getBboxMunicipio(codigoIbge) ?? {
		minLat: Number(row.lat) - 0.35,
		maxLat: Number(row.lat) + 0.35,
		minLon: Number(row.lon) - 0.35,
		maxLon: Number(row.lon) + 0.35,
	};
	const bboxRaw = parseJsonSafe<Partial<MunicipioBbox> | null>(row.bbox_json, null);
	const bbox: MunicipioBbox = {
		minLat: Number.isFinite(Number(bboxRaw?.minLat)) ? Number(bboxRaw!.minLat) : bboxPadrao.minLat,
		maxLat: Number.isFinite(Number(bboxRaw?.maxLat)) ? Number(bboxRaw!.maxLat) : bboxPadrao.maxLat,
		minLon: Number.isFinite(Number(bboxRaw?.minLon)) ? Number(bboxRaw!.minLon) : bboxPadrao.minLon,
		maxLon: Number.isFinite(Number(bboxRaw?.maxLon)) ? Number(bboxRaw!.maxLon) : bboxPadrao.maxLon,
	};
	const hidro = String(row.hidro_modelo ?? "nenhum");
	const hidroModelo: HidroModelo =
		hidro === "bitumirim_uvaia" || hidro === "ana_basico" ? hidro : "nenhum";
	const locs = parseJsonSafe<LocalidadeMunicipio[] | undefined>(
		row.localidades_json,
		undefined,
	);
	return {
		slug: String(row.slug),
		nome: String(row.nome),
		uf: String(row.uf ?? "PR"),
		codigoIbge,
		lat: Number(row.lat),
		lon: Number(row.lon),
		bbox,
		ativo: Number(row.ativo ?? 1) === 1,
		padrao: Number(row.padrao ?? 0) === 1,
		ordem: Number(row.ordem ?? 99),
		copelNome: String(row.copel_nome ?? row.nome ?? "").toUpperCase(),
		copelTotalUcs: Math.max(1, Number(row.copel_total_ucs ?? 5000)),
		copelPushMinUcs: Math.max(1, Number(row.copel_push_min_ucs ?? 100)),
		saneparNome: String(row.sanepar_nome ?? row.nome ?? ""),
		cemadenEstacoes: parseJsonSafe<CemadenEstacaoConfig[]>(row.cemaden_estacoes_json, []),
		anaEstacoes: parseJsonSafe<AnaEstacaoConfig[]>(row.ana_estacoes_json, []),
		hidroModelo,
		localidadesUrl: row.localidades_url ? String(row.localidades_url) : null,
		...(Array.isArray(locs) && locs.length > 0 ? { localidades: locs } : {}),
		estacaoReferencia: row.estacao_referencia ? String(row.estacao_referencia) : null,
		atualizadoEm: row.atualizado_em ? Number(row.atualizado_em) : undefined,
	};
}

/**
 * Garante a tabela `municipios` e insere o seed inicial de forma idempotente
 * (`INSERT OR IGNORE`, preservando alterações feitas depois no banco/admin).
 */
export async function garantirTabelaMunicipios(): Promise<void> {
	const db = await getDbClient();
	await db.execute(`CREATE TABLE IF NOT EXISTS municipios (
		slug TEXT PRIMARY KEY,
		nome TEXT NOT NULL,
		uf TEXT NOT NULL DEFAULT 'PR',
		codigo_ibge TEXT NOT NULL,
		lat REAL NOT NULL,
		lon REAL NOT NULL,
		bbox_json TEXT,
		ativo INTEGER NOT NULL DEFAULT 1,
		padrao INTEGER NOT NULL DEFAULT 0,
		ordem INTEGER NOT NULL DEFAULT 99,
		copel_nome TEXT NOT NULL,
		copel_total_ucs INTEGER NOT NULL DEFAULT 5000,
		copel_push_min_ucs INTEGER NOT NULL DEFAULT 100,
		sanepar_nome TEXT NOT NULL,
		cemaden_estacoes_json TEXT NOT NULL DEFAULT '[]',
		ana_estacoes_json TEXT NOT NULL DEFAULT '[]',
		hidro_modelo TEXT NOT NULL DEFAULT 'nenhum',
		localidades_url TEXT,
		localidades_json TEXT,
		estacao_referencia TEXT,
		atualizado_em INTEGER NOT NULL
	)`);

	const agora = Date.now();
	for (const m of MUNICIPIOS_SEED) {
		await db.execute({
			sql: `INSERT OR IGNORE INTO municipios (
				slug, nome, uf, codigo_ibge, lat, lon, bbox_json,
				ativo, padrao, ordem, copel_nome, copel_total_ucs, copel_push_min_ucs,
				sanepar_nome, cemaden_estacoes_json, ana_estacoes_json, hidro_modelo,
				localidades_url, localidades_json, estacao_referencia, atualizado_em
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				m.slug,
				m.nome,
				m.uf,
				m.codigoIbge,
				m.lat,
				m.lon,
				JSON.stringify(m.bbox),
				m.ativo ? 1 : 0,
				m.padrao ? 1 : 0,
				m.ordem,
				m.copelNome,
				m.copelTotalUcs,
				m.copelPushMinUcs,
				m.saneparNome,
				JSON.stringify(m.cemadenEstacoes),
				JSON.stringify(m.anaEstacoes),
				m.hidroModelo,
				m.localidadesUrl,
				m.localidades ? JSON.stringify(m.localidades) : null,
				m.estacaoReferencia ?? null,
				agora,
			],
		});
	}
}

/**
 * Lista todos os municípios (ou somente os ativos) com cache em memória.
 * Se o banco ainda não estiver inicializado ou indisponível, retorna o seed
 * em memória (fail-safe).
 */
export async function listarMunicipios(opcoes?: {
	apenasAtivos?: boolean;
	ignorarCache?: boolean;
}): Promise<MunicipioConfig[]> {
	const apenasAtivos = opcoes?.apenasAtivos ?? true;
	const agora = Date.now();
	if (
		!opcoes?.ignorarCache &&
		cacheMunicipios &&
		agora - cacheMunicipios.loadedAt < CACHE_TTL_MS
	) {
		return apenasAtivos
			? cacheMunicipios.data.filter((m) => m.ativo)
			: [...cacheMunicipios.data];
	}

	try {
		const db = await getDbClient();
		const res = await db.execute(
			"SELECT * FROM municipios ORDER BY padrao DESC, ordem ASC, nome ASC",
		);
		if (res.rows.length > 0) {
			const list = res.rows.map((r) => rowToMunicipio(r as unknown as Record<string, unknown>));
			cacheMunicipios = { data: list, loadedAt: agora };
			return apenasAtivos ? list.filter((m) => m.ativo) : [...list];
		}
	} catch (err) {
		logger.warn("Leitura da tabela municipios falhou; usando seed em memória", {
			error: err instanceof Error ? err.message : String(err),
		});
	}

	return apenasAtivos
		? MUNICIPIOS_SEED.filter((m) => m.ativo)
		: [...MUNICIPIOS_SEED];
}

/**
 * Resolve um município pelo `slug` (ou retorna o município padrão se omitido).
 * Retorna `null` se o slug informado não existir (ou não estiver ativo quando `apenasAtivos=true`).
 */
export async function obterMunicipio(
	slugRaw?: string | null,
	opcoes?: { apenasAtivos?: boolean; fallbackPadrao?: boolean },
): Promise<MunicipioConfig | null> {
	const list = await listarMunicipios({ apenasAtivos: opcoes?.apenasAtivos ?? true });
	const slug = normalizarSlugMunicipio(slugRaw);
	if (slug) {
		const hit = list.find((m) => m.slug === slug);
		if (hit) return hit;
		if (!opcoes?.fallbackPadrao) return null;
	}
	return list.find((m) => m.padrao) ?? list[0] ?? MUNICIPIOS_SEED[0];
}

/**
 * Salva ou atualiza um município no banco (usado pelo admin ou scripts de seed).
 */
export async function salvarMunicipio(cfg: MunicipioConfig): Promise<MunicipioConfig> {
	const slug = normalizarSlugMunicipio(cfg.slug || cfg.nome);
	if (!slug) throw new Error("slug do município inválido");
	await garantirTabelaMunicipios();
	const db = await getDbClient();
	const bbox = cfg.bbox ?? getBboxMunicipio(cfg.codigoIbge) ?? {
		minLat: cfg.lat - 0.35,
		maxLat: cfg.lat + 0.35,
		minLon: cfg.lon - 0.35,
		maxLon: cfg.lon + 0.35,
	};
	const agora = Date.now();
	await db.execute({
		sql: `INSERT OR REPLACE INTO municipios (
			slug, nome, uf, codigo_ibge, lat, lon, bbox_json,
			ativo, padrao, ordem, copel_nome, copel_total_ucs, copel_push_min_ucs,
			sanepar_nome, cemaden_estacoes_json, ana_estacoes_json, hidro_modelo,
			localidades_url, localidades_json, estacao_referencia, atualizado_em
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			slug,
			cfg.nome.trim(),
			(cfg.uf || "PR").toUpperCase().slice(0, 2),
			cfg.codigoIbge.trim(),
			cfg.lat,
			cfg.lon,
			JSON.stringify(bbox),
			cfg.ativo ? 1 : 0,
			cfg.padrao ? 1 : 0,
			cfg.ordem ?? 99,
			(cfg.copelNome || cfg.nome).toUpperCase().trim(),
			Math.max(1, Math.round(cfg.copelTotalUcs || 5000)),
			Math.max(1, Math.round(cfg.copelPushMinUcs || 100)),
			(cfg.saneparNome || cfg.nome).trim(),
			JSON.stringify(cfg.cemadenEstacoes ?? []),
			JSON.stringify(cfg.anaEstacoes ?? []),
			cfg.hidroModelo ?? "nenhum",
			cfg.localidadesUrl ?? null,
			cfg.localidades ? JSON.stringify(cfg.localidades) : null,
			cfg.estacaoReferencia ?? null,
			agora,
		],
	});
	invalidarCacheMunicipios();
	return { ...cfg, slug, bbox, atualizadoEm: agora };
}

/** Resumo público enxuto para o seletor de cidades no frontend e modal de push. */
export function resumirMunicipioPublico(m: MunicipioConfig) {
	return {
		slug: m.slug,
		nome: m.nome,
		uf: m.uf,
		codigoIbge: m.codigoIbge,
		lat: m.lat,
		lon: m.lon,
		bbox: m.bbox,
		padrao: m.padrao,
		ordem: m.ordem,
		copelTotalUcs: m.copelTotalUcs,
		hidroAtivo: m.hidroModelo !== "nenhum" && m.anaEstacoes.length > 0,
		localidadesUrl: m.localidadesUrl,
		geoUrl: `/api/geo/${m.slug}`,
		estacaoReferencia: m.estacaoReferencia ?? null,
	};
}
