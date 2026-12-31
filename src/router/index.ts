/**
 * Router principal do Monitor Ipiranga — extraído de src/index.ts (01/10/2026).
 *
 * Escopo: handleRequest (o roteador HTTP) + rotas de saúde/status.
 * As rotas admin/WebAuthn vivem em ./admin.ts, as de push em ./push.ts.
 * Pensado para uso agêntico: mexa em UMA rota lendo só este módulo.
 */
import {
	getClientIp,
	getHeader,
	getReqJson,
	type IncomingRequest,
} from "../http-helpers.js";
import { loadConfig } from "../config.js";
import { logger } from "../logger.js";
import {
	ensureInitialized,
	loadWeatherState,
	getTracker,
} from "../runtime-state.js";
import { syncWeatherCycle } from "../sync-weather.js";
import { handleAdminRoutes } from "./admin.js";
import { handlePushRoutes } from "./push.js";
import { getCachedWeatherState } from "../weather-collector.js";
import {
	getDailyStatsSummary,
	getDbClient,
	getLatestNowcastBulletin,
	saveEventLog,
} from "../db.js";
import {
	checkRateLimit,
	checkRateLimitScope,
	checkRateLimitShared,
} from "../rate-limiter.js";
import {
	renderJsonLd,
	renderLlmsInstructions,
	renderLlmsTxt,
} from "../llm-formatter.js";
import { buildUnifiedReport, runAllChecks } from "../checker.js";
import { getRadarNowcast } from "../nowcast-service.js";
import {
	avaliarSaudeMonitor,
	derivarFontes,
	lerSourceHealth,
	salvarSourceHealth,
} from "../source-health.js";
import {
	sendUnifiedReport,
	sendSaneparAlert,
} from "../telegram.js";
import type { UnifiedReport, WeatherState } from "../types.js";
import { EventTracker } from "../state.js";

const config = loadConfig();
let lastUnifiedReportTime = 0;
let lastUnifiedReport: UnifiedReport | null = null;
const startTime = Date.now();

const ALLOWED_ORIGINS = new Set([
	"https://servicos-status.vercel.app",
	"https://os-status.vercel.app",
	"http://localhost:3030",
]);


export async function runChecks(): Promise<void> {
	await ensureInitialized();
	logger.info("Starting check cycle");

	const data = await runAllChecks(config, getTracker());

	// Aqui rodava o ciclo das OPERADORAS: debounce de falhas, gravação de
	// conectividade/BGP no banco, nível agregado (assessLevel) e o alerta no
	// Telegram ("Todas as operadoras OK"). Removido em 22/09/2026 — os testes de
	// operadora/ISP saíram do produto e não geram mais dado.

	// Per-event alerts for COPEL
	const entregasCopel: Array<{ id: string; telegram: boolean; pushRecebidos: number; pushFalhas: number }> = [];
	let agrupamentoProcessado = false;
	if (data.copelConsultaOk) {
		try {
			const { prepararPropostaCopel } = await import("../copel-simulacao.js");
			const { processarAvisosCopelAgrupados } = await import("../copel-agrupado.js");
			const proposta = await prepararPropostaCopel(data, config.copelTotalConsumersCity);
			await processarAvisosCopelAgrupados(proposta.data, proposta.motivos, config.telegramBotToken, config.telegramChatId, config.copelTotalConsumersCity);
			agrupamentoProcessado = true;
		} catch (error) {
			logger.warn("Falha ao processar avisos agrupados Copel", { error: String(error) });
		}
	}
	for (const outage of data.newCopelOutages) {
		await saveEventLog(
			"copel",
			`Queda de Energia (${outage.ehProgramada ? "Programada" : "Emergencial"})`,
			outage.bairro || "Ipiranga",
			`Equipe: ${outage.statusEquipe || "Pendente"} | Previsão: ${outage.previsaoRestabelecimento || "Sem previsão"}`,
			outage.qtdConsumidores || 0,
		);
	}
	try {
		const { registrarSimulacaoCopel } = await import("../copel-simulacao.js");
		if (agrupamentoProcessado) await registrarSimulacaoCopel(data, config.copelTotalConsumersCity, entregasCopel);
	} catch (error) {
		logger.warn("Falha ao registrar simulação Copel", { error: String(error) });
	}

	// Per-event alerts for Sanepar
	for (const intr of data.newSaneparInterruptions) {
		await sendSaneparAlert(
			intr,
			config.telegramBotToken,
			config.telegramChatId,
		);
		await saveEventLog(
			"sanepar",
			`Interrupção de Água - ${intr.motivo || "Manutenção"}`,
			intr.bairro || intr.cidade || "Ipiranga",
			`Início: ${intr.inicio} | Fim: ${intr.fim}`,
			0,
		);
	}

	// Build and optionally send unified report
	lastUnifiedReport = await buildUnifiedReport(
		data,
		config.copelTotalConsumersCity,
	);
	// Heartbeat por fonte (meta-monitoria, 30/09/2026): grava o que este ciclo
	// CONSEGUIU ler no Turso — é a base do /health (que sobrevive a cold start)
	// e do alerta "fonte X parou há N min" do vigia externo. Nunca derruba o ciclo.
	try {
		await salvarSourceHealth(derivarFontes(getCachedWeatherState(), data));
	} catch (err) {
		logger.warn("Heartbeat de fontes falhou (não crítico)", {
			error: String(err),
		});
	}
	const now = Date.now();
	if (
		config.unifiedReportIntervalMs > 0 &&
		now - lastUnifiedReportTime >= config.unifiedReportIntervalMs
	) {
		lastUnifiedReportTime = now;
		await sendUnifiedReport(
			lastUnifiedReport,
			config.telegramBotToken,
			config.telegramChatId,
		);
	}

	logger.info("Check cycle completed", {
		activeCopel: data.copelOutages.length,
		newCopel: data.newCopelOutages.length,
		activeSanepar: data.saneparInterruptions.length,
		newSanepar: data.newSaneparInterruptions.length,
		alertLevel: lastUnifiedReport?.overallStatus ?? "ok",
	});
}


async function handleHealth(): Promise<Response> {
	// ATENÇÃO: até 22/09/2026 este endpoint media o nível das OPERADORAS
	// (checkResults). Com a remoção da telefonia/ISP esse mapa ficou sempre
	// vazio e o /health responderia "healthy" para sempre — falha silenciosa
	// para qualquer monitor de uptime apontado nele. Agora reflete os serviços
	// monitorados de verdade (COPEL/Sanepar) pelo relatório unificado.
	//
	// 30/09/2026 (Plano 1 da meta-monitoria): `status` passa a ser a saúde DO
	// MONITOR (ele está conseguindo enxergar as fontes?), não o estado do
	// mundo. Instância fria sem relatório era "degraded" para sempre — hoje é
	// "unknown" sem histórico e o estado real vem do Turso (source_health),
	// que sobrevive a cold start. O estado do mundo continua em `level`/
	// `services` (ex.: Copel com 58 UCs sem luz é `level: critical`, não
	// problema do monitor).
	const services = lastUnifiedReport?.services ?? [];
	const levelCounts = {
		critical: services.filter((s) => s.status === "critical").length,
		warn: services.filter((s) => s.status === "warn").length,
		ok: services.filter((s) => s.status === "ok").length,
	};
	const fontes = await lerSourceHealth();
	const saude = avaliarSaudeMonitor(fontes);

	return Response.json({
		status: saude.status,
		level: lastUnifiedReport?.overallStatus ?? "ok",
		uptime: Math.floor((Date.now() - startTime) / 1000),
		serviceCount: services.length,
		services: services.map((s) => ({ name: s.name, status: s.status })),
		levels: levelCounts,
		lastCheck: lastUnifiedReport?.generatedAt ?? null,
		// Heartbeat por fonte (0-8 linhas). `idadeMin` = minutos desde o último
		// sucesso; `falhasConsecutivas` conta seguidas. O vigia externo alerta
		// por linha — "quem" morreu, não só "algo morreu".
		sources: fontes.map((f) => ({
			nome: f.nome,
			rotulo: f.rotulo,
			ok: f.ok,
			idadeMin:
				f.ultimoSucesso === null
					? null
					: Math.round((Date.now() - f.ultimoSucesso) / 60_000),
			ultimaTentativa: f.ultimaTentativa,
			ultimoSucesso: f.ultimoSucesso,
			ultimoErro: f.ultimoErro,
			falhasConsecutivas: f.falhasConsecutivas,
			detalhe: f.detalhe,
		})),
		dataAgeSec: saude.dataAgeSec,
		problemas: saude.problemas,
		timestamp: Date.now(),
	});
}

// handleStatus (/api/status) e handleHistory (/api/history) serviam só as
// operadoras: listavam conectividade/BGP por operadora e o histórico de
// medições. Removidos em 22/09/2026 com as rotas — os dados não são mais
// coletados, então os endpoints só poderiam devolver vazio.


function handleServices(): Response {
	if (!lastUnifiedReport) {
		return Response.json({ services: [], generatedAt: null });
	}
	return Response.json(lastUnifiedReport);
}

let weatherInterval: ReturnType<typeof setInterval> | null = null;

// O TTL do boletim narrativo agora vive em llm-bulletin.ts (avaliarReuso), junto
// com as checagens de medição/cenário. Havia um TTL separado aqui e as duas
// lógicas divergiram — o texto congelado passava pela checagem de fora.

/** Exportado para o /api/cron (api/cron.ts) rodar o ciclo completo de clima+radar+NIM. */
// Ciclo de clima: extraído para src/sync-weather.ts (01/10/2026).

/**
 * Estado do clima para servir requisições: memória (instância quente) →
 * cache compartilhado no Turso (gravado pelo cron a cada 10 min) → null
 * (o chamador cai no sync inline como último recurso). Remove o ciclo VLM
 * completo do request path — visitante nunca espera o VLM.
 */
/**
 * Recorte do payload /api/weather (22/09/2026).
 *
 * Medido: 292 KB, dos quais 253 KB eram `nowcast.frames` — e o front usa SÓ o
 * último frame (frames[length-1]) para as setas de direção, mais a contagem e o
 * horário. Em celular (1,6 Mbps) isso é ~1,2 s de banda roubada do próprio
 * radar, que aparece na mesma tela. O estado INTERNO continua completo (é ele
 * que a análise, o boletim e o push consomem) — o recorte é só na saída HTTP.
 */

function enxugarPayloadParaCliente(state: WeatherState | null, dashboard = false): unknown {
	if (!state || !state.nowcast) return state;
	const nc = state.nowcast;
	const frames = nc.frames ?? [];
	const duplicateBulletin = dashboard && state.bulletin?.bulletin &&
		state.bulletin.bulletin === state.nowcastBulletin?.text &&
		state.bulletin.source === state.nowcastBulletin?.source &&
		state.bulletin.generatedAt === state.nowcastBulletin?.generatedAt;
	return {
		...state,
		...(duplicateBulletin ? { bulletin: null } : {}),
		nowcast: {
			...nc,
			frames: frames.length > 1 ? [frames[frames.length - 1]] : frames,
			framesTotal: nc.framesTotal ?? frames.length,
		},
	};
}


function edgeCacheHeaders(
	browserSec: number,
	cdnSec: number,
	swrSec: number,
): Record<string, string> {
	return {
		"Cache-Control": `public, max-age=${browserSec}, s-maxage=${cdnSec}, stale-while-revalidate=${swrSec}`,
		"Vercel-CDN-Cache-Control": `public, s-maxage=${cdnSec}, stale-while-revalidate=${swrSec}`,
	};
}

export async function handleRequest(
	reqIn: IncomingRequest | string,
): Promise<Response> {
	// O schema é preparado pelo cron ou pela inicialização do servidor local.
	// Leitores serverless não devem executar migrações a cada cold start.

	// Normaliza: string (URL) vira objeto; Request nativo já é IncomingRequest
	const req: IncomingRequest =
		typeof reqIn === "string" ? { url: reqIn, method: "GET" } : reqIn;

	let rawUrl = req.url || "/";
	if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) {
		const host = getHeader(req, "host") || "servicos-status.vercel.app";
		rawUrl = `http://${host}${rawUrl.startsWith("/") ? "" : "/"}${rawUrl}`;
	}

	const url = new URL(rawUrl);
	const path = url.pathname;
	const method = (req.method || "GET").toUpperCase();

	if (method === "OPTIONS") {
		const origin = getHeader(req, "origin");
		const headers: Record<string, string> = {
			"Access-Control-Allow-Methods": "GET, POST, OPTIONS, HEAD",
			"Access-Control-Allow-Headers": "Content-Type, Authorization",
		};
		if (origin && ALLOWED_ORIGINS.has(origin)) {
			headers["Access-Control-Allow-Origin"] = origin;
			headers["Vary"] = "Origin";
		}
		return new Response(null, { status: 204, headers });
	}

	// Rotas de leitura: rejeitar métodos de escrita (405) em vez de responder
	// 200 para POST/PUT/DELETE/PATCH (achado pentest 2026-08-12).
	const READ_ONLY_PATHS = new Set([
		"/health",
		"/llms.txt",
		"/llms-full.txt",
		"/llms-instructions.txt",
		"/chuva-hoje",
		"/rio-bitumirim",
		"/como-ler-radar",
		"/sitemap.xml",
		"/api/services",
		"/api/report",
		"/api/weather",
		"/api/weather/radar",
		"/api/weather/nowcast",
		"/api/weather/json-ld",
		"/api/weather/bulletin",
		"/api/hidro",
		"/api/alertas",
		"/api/stats/daily",
		"/api/stats",
		"/api/push/status",
	]);
	if (READ_ONLY_PATHS.has(path) && method !== "GET" && method !== "HEAD") {
		return new Response(JSON.stringify({ error: "Método não permitido" }), {
			status: 405,
			headers: { "Content-Type": "application/json", Allow: "GET, HEAD" },
		});
	}

	// Rate limit dos /llms* (pentest 26/09/2026): estes endpoints ficavam ANTES
	// do bloco de limite dos /api/* e sem limite próprio — em instância fria
	// cada request podia cair em syncWeatherCycle() (cota NIM/LLM). 30/min:
	// folgado para crawler de IA legítimo, apertado para abuso. Contador
	// compartilhado (o Map por instância não segura rajada).
	if (
		path === "/llms.txt" ||
		path === "/llms-full.txt" ||
		path === "/llms-instructions.txt"
	) {
		const { checkRateLimitShared } = await import("../rate-limiter.js");
		const { allowed, retryAfter } = await checkRateLimitShared(
			getClientIp(req),
			30,
			"llms",
		);
		if (!allowed) {
			return new Response(
				JSON.stringify({ error: "Too many requests", retryAfter }),
				{
					status: 429,
					headers: {
						"Content-Type": "application/json",
						"Retry-After": String(retryAfter),
					},
				},
			);
		}
	}

	// Serve llms.txt endpoints without rate limits
	if (path === "/llms.txt" || path === "/llms-full.txt") {
		// Staleness check (Achado 1): igual ao /api/weather — não servir estado
		// velho de instância quente. O sync reutiliza o boletim persistido no
		// Turso enquanto < 10 min, então não gasta cota NIM à toa. O estado
		// compartilhado no Turso (cron de 10 min) cobre instâncias frias sem
		// regenerar o ciclo VLM inline (achado 2026-08-15).
		let state = await loadWeatherState();
		if (!state) state = await loadWeatherState(24 * 60 * 60_000);
		const text = renderLlmsTxt(state, lastUnifiedReport);
		return new Response(text, {
			headers: {
				"Content-Type": "text/plain; charset=utf-8",
				...edgeCacheHeaders(60, 180, 600),
			},
		});
	}

	// Instruções para agentes separadas dos dados (Achado 7): /llms.txt só tem
	// dado + metadados; o imperativo fica aqui, fora do payload de dados.
	if (path === "/llms-instructions.txt") {
		return new Response(renderLlmsInstructions(), {
			headers: {
				"Content-Type": "text/plain; charset=utf-8",
				...edgeCacheHeaders(1800, 3600, 86400),
			},
		});
	}

	// Rate limit all /api/* endpoints except /health
	if (path.startsWith("/api/")) {
		const ip = getClientIp(req);
		// /api/push/status é config PÚBLICA do botão de notificações (VAPID
		// pública + contagem): o frontend consulta no load de toda página.
		// Rate limit comum (10/min) fazia o botão SUMIR silenciosamente quando
		// o visitante recarregava muito (bug reportado 2026-08-12). Sem
		// rate limit, como /health — endpoint leve e sem dados sensíveis.
		if (path === "/api/push/status") {
			// sem rate limit — o botão precisa responder sempre
		} else if (path === "/api/track") {
			const { allowed, retryAfter } = checkRateLimitScope(ip, 120, "track");
			if (!allowed) {
				return new Response(
					JSON.stringify({ error: "Too many requests", retryAfter }),
					{
						status: 429,
						headers: {
							"Content-Type": "application/json",
							"Retry-After": String(retryAfter),
						},
					},
				);
			}
		} else if (path.startsWith("/api/admin/")) {
			const { allowed, retryAfter } = checkRateLimitScope(ip, 20, "admin");
			if (!allowed) {
				return new Response(
					JSON.stringify({ error: "Too many requests", retryAfter }),
					{
						status: 429,
						headers: {
							"Content-Type": "application/json",
							"Retry-After": String(retryAfter),
						},
					},
				);
			}
		} else {
			const { allowed, retryAfter } = checkRateLimit(ip);
			if (!allowed) {
				return new Response(
					JSON.stringify({
						error: "Too many requests",
						retryAfter,
						limit: "10 requests per minute",
					}),
					{
						status: 429,
						headers: {
							"Content-Type": "application/json",
							"Retry-After": String(retryAfter),
							"X-RateLimit-Limit": "10",
							"X-RateLimit-Remaining": "0",
							"X-RateLimit-Reset": String(
								Math.ceil((Date.now() + retryAfter * 1000) / 1000),
							),
						},
					},
				);
			}
		}
	}

	try {
		// Páginas de resposta direta (conteúdo indexável + LLM-friendly). HTML puro
		// servido do MESMO estado do dashboard: o texto não depende de JavaScript,
		// porque quem lê é buscador, agente de IA e leitor de tela — nenhum deles
		// executa script.
		if (
			path === "/chuva-hoje" ||
			path === "/rio-bitumirim" ||
			path === "/como-ler-radar"
		) {
			const { renderChuvaHoje, renderRioBitumirim, renderComoLerRadar } =
				await import("../paginas-conteudo.js");
			// Mesma regra do /api/weather: instância fria serve o último estado
			// persistido em vez de fazer o visitante esperar o ciclo completo.
			let state = await loadWeatherState();
			if (!state) state = await loadWeatherState(3 * 60 * 60_000);
			const html =
				path === "/chuva-hoje"
					? renderChuvaHoje(state)
					: path === "/rio-bitumirim"
						? renderRioBitumirim(state)
						: renderComoLerRadar(state);
			return new Response(html, {
				headers: {
					"Content-Type": "text/html; charset=utf-8",
					...edgeCacheHeaders(60, 300, 900),
				},
			});
		}
		if (path === "/sitemap.xml") {
			const { renderSitemap } = await import("../paginas-conteudo.js");
			const state = await loadWeatherState();
			return new Response(renderSitemap(state), {
				headers: {
					"Content-Type": "application/xml; charset=utf-8",
					...edgeCacheHeaders(600, 1800, 86400),
				},
			});
		}
		const resolverCidade = async () => {
			const { obterMunicipio } = await import("../municipios.js");
			return (
				(await obterMunicipio(url.searchParams.get("cidade"), { fallbackPadrao: true })) ??
				null
			);
		};
		const carregarEstadoCidade = async (
			maxAgeMs = 3 * 60 * 60_000,
		): Promise<{ slug: string; state: WeatherState | null }> => {
			const mun = await resolverCidade();
			const slug = mun?.slug ?? "ipiranga";
			if (slug === "ipiranga") {
				return { slug, state: await loadWeatherState(maxAgeMs) };
			}
			const { getCachedWeatherStateForMunicipio, setCachedWeatherStateForMunicipio } =
				await import("../weather-collector.js");
			const mem = getCachedWeatherStateForMunicipio(slug);
			if (mem && Date.now() - mem.updatedAt < 15 * 60_000) {
				return { slug, state: mem };
			}
			const { getWeatherStateCacheMunicipio, saveWeatherStateCacheMunicipio } =
				await import("../db.js");
			const persisted = await getWeatherStateCacheMunicipio(slug).catch(() => null);
			if (persisted && Date.now() - persisted.updatedAt < maxAgeMs) {
				try {
					const parsed = JSON.parse(persisted.payload) as WeatherState;
					setCachedWeatherStateForMunicipio(slug, parsed);
					return { slug, state: parsed };
				} catch {}
			}
			// Fallback sob demanda: se o município acabou de ser cadastrado e o cron
			// ainda não rodou, projeta na hora a partir do radar regional já em cache!
			const baseState = await loadWeatherState(maxAgeMs);
			if (baseState && mun) {
				try {
					const { construirWeatherStateMunicipio } = await import("../sync-municipios.js");
					const projected = await construirWeatherStateMunicipio(mun, baseState, null);
					setCachedWeatherStateForMunicipio(slug, projected);
					saveWeatherStateCacheMunicipio(slug, JSON.stringify(projected)).catch(() => {});
					return { slug, state: projected };
				} catch (err) {
					logger.warn("Projeção sob demanda do município falhou", {
						slug,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
			return { slug, state: null };
		};

		if (path === "/health" || path === "/health/") return handleHealth();
		if (path === "/api/services" || path === "/api/report") {
			const mun = await resolverCidade();
			const slug = mun?.slug ?? "ipiranga";
			try {
				const { getServicesSnapshotMunicipio, saveServicesSnapshotMunicipio } =
					await import("../db.js");
				const snapshot = await getServicesSnapshotMunicipio(slug);
				if (snapshot) {
					return Response.json(JSON.parse(snapshot.payload), {
						headers: edgeCacheHeaders(15, 60, 540),
					});
				}
				if (slug !== "ipiranga" && mun) {
					// Fallback sob demanda para cidade recém-cadastrada antes do 1º cron
					const { runChecksMultiMunicipio, buildUnifiedReport } =
						await import("../checker.js");
					const { EventTracker } = await import("../state.js");
					const tracker = new EventTracker();
					const checks = await runChecksMultiMunicipio(loadConfig(), tracker, [mun]);
					const munData = checks.get(slug);
					if (munData) {
						const report = await buildUnifiedReport(munData, mun.copelTotalUcs);
						const payload = JSON.stringify(report);
						saveServicesSnapshotMunicipio(slug, payload).catch(() => {});
						return Response.json(report, { headers: edgeCacheHeaders(15, 60, 540) });
					}
				}
			} catch (error) {
				logger.warn("Snapshot de serviços indisponível", { slug, error: String(error) });
			}
			return handleServices();
		}
		if (path === "/api/weather" || path === "/api/weather/radar") {
			const { slug, state } = await carregarEstadoCidade(3 * 60 * 60_000);
			if (state && Date.now() - state.updatedAt > 15 * 60_000) {
				logger.warn("Servindo estado PERSISTIDO mais velho que o TTL", {
					slug,
					idadeMin: Math.round((Date.now() - state.updatedAt) / 60_000),
				});
			}
			if (!state) return Response.json({ error: "Dados indisponíveis; aguarde a atualização" }, { status: 503 });
			const enxuto = enxugarPayloadParaCliente(
				state,
				url.searchParams.get("view") === "dashboard",
			);
			return Response.json(
				enxuto ? { ...enxuto, municipioSlug: slug } : { error: "Sem dados climatológicos no momento" },
				{
					headers: edgeCacheHeaders(30, 60, 600),
				},
			);
		}
		if (path === "/api/weather/nowcast") {
			const { state } = await carregarEstadoCidade(24 * 60 * 60_000);
			const nowcast = state?.nowcast;
			if (!nowcast) return Response.json({ error: "Dados indisponíveis; aguarde a atualização" }, { status: 503 });
			return Response.json(nowcast, {
				headers: edgeCacheHeaders(60, 120, 600),
			});
		}
		if (path === "/api/weather/json-ld") {
			const jsonLd = renderJsonLd(getCachedWeatherState(), lastUnifiedReport);
			return new Response(JSON.stringify(jsonLd, null, 2), {
				headers: {
					"Content-Type": "application/ld+json; charset=utf-8",
					...edgeCacheHeaders(120, 300, 900),
				},
			});
		}
		if (path === "/api/weather/bulletin") {
			const { slug, state } = await carregarEstadoCidade(3 * 60 * 60_000);
			const cached = state?.nowcastBulletin ?? state?.bulletin ?? null;
			if (cached) {
				const text = "text" in cached ? cached.text : (cached.bulletin ?? null);
				return Response.json(
					{
						municipio: slug,
						bulletin: text,
						source: cached.source ?? null,
						timestamp: Date.now(),
					},
					{ headers: edgeCacheHeaders(60, 120, 600) },
				);
			}
			const persisted = await getLatestNowcastBulletin();
			return Response.json(
				{
					municipio: slug,
					bulletin: persisted?.text ?? null,
					source: persisted?.source ?? null,
					generatedAt: persisted?.generatedAt ?? null,
					timestamp: Date.now(),
				},
				{ headers: edgeCacheHeaders(60, 120, 600) },
			);
		}

		if (path === "/api/hidro") {
			const { state } = await carregarEstadoCidade(3 * 60 * 60_000);
			const hidro = state?.hidro ?? null;
			if (!hidro) {
				return Response.json(
					{
						error:
							"Dados hidro ainda não disponíveis — aguarde o próximo ciclo",
					},
					{ status: 503, headers: { "Cache-Control": "public, max-age=30" } },
				);
			}
			return Response.json(hidro, {
				headers: edgeCacheHeaders(60, 120, 600),
			});
		}

		if (path === "/api/alertas") {
			const { state } = await carregarEstadoCidade(3 * 60 * 60_000);
			const payload = {
				unificado: state?.alertaUnificado ?? null,
				oficiais: state?.alertasOficiais ?? null,
			};
			if (!payload.unificado) {
				return Response.json(
					{ error: "Alerta ainda não calculado — aguarde o próximo ciclo" },
					{ status: 503, headers: { "Cache-Control": "public, max-age=30" } },
				);
			}
			return Response.json(payload, {
				headers: edgeCacheHeaders(60, 120, 600),
			});
		}

		if (path === "/api/check" && method === "POST") {
			// Dispara ciclo completo (probes externos + NIM + Telegram): só
			// com Bearer CRON_SECRET — nunca público (achado pentest:
			// qualquer um gastava cota e spammava alertas).
			const cronSecret = loadConfig().cronSecret;
			const auth = getHeader(req, "authorization") ?? "";
			if (!cronSecret || auth !== `Bearer ${cronSecret}`) {
				return new Response(JSON.stringify({ error: "Não autorizado" }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				});
			}
			const db = await getDbClient();
			await db.execute("CREATE TABLE IF NOT EXISTS cron_cycle_lock (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL, last_completed_at INTEGER NOT NULL DEFAULT 0)");
			const owner = crypto.randomUUID();
			const now = Date.now();
			const lock = await db.execute({ sql: `INSERT INTO cron_cycle_lock (id, owner, expires_at, last_completed_at) VALUES (1, ?, ?, 0)
				ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at
				WHERE cron_cycle_lock.expires_at <= ? AND cron_cycle_lock.last_completed_at <= ? RETURNING owner`, args: [owner, now + 120_000, now, now - 9 * 60_000] });
			if (!lock.rows.length) return Response.json({ status: "skipped", reason: "cycle already running or recently completed" });
			try {
				await runChecks();
				await db.execute({ sql: "UPDATE cron_cycle_lock SET expires_at = ?, last_completed_at = ? WHERE id = 1 AND owner = ?", args: [Date.now() + 120_000, Date.now(), owner] });
			} catch (error) {
				await db.execute({ sql: "DELETE FROM cron_cycle_lock WHERE id = 1 AND owner = ?", args: [owner] }).catch(() => {});
				throw error;
			}
			return Response.json({ status: "ok", timestamp: Date.now() });
		}
		// ===== Telemetria de uso (acessos, instalações, sessões) =====
		if (path === "/api/track" && method === "POST") {
			try {
				const { trackEvent } = await import("../admin.js");
				const body = (await getReqJson(req)) as {
					event?: string;
					sessionId?: string;
				};
				const tipo = String(body?.event ?? "");
				if (!["pageview", "install", "heartbeat"].includes(tipo)) {
					return new Response(JSON.stringify({ error: "evento inválido" }), {
						status: 400,
						headers: { "Content-Type": "application/json" },
					});
				}
				await trackEvent(tipo, body?.sessionId ? String(body.sessionId) : null);
				return Response.json({ status: "ok", timestamp: Date.now() });
			} catch (err: unknown) {
				const errMsg = err instanceof Error ? err.message : String(err);
				logger.error("Handler error", { path, error: errMsg });
				return new Response(JSON.stringify({ error: "Requisição inválida" }), {
					status: 400,
					headers: { "Content-Type": "application/json" },
				});
			}
		}
		// ===== Cadastro agnóstico de municípios + contorno IBGE dinâmico =====
		if (path === "/api/municipios" && (method === "GET" || method === "HEAD")) {
			const { listarMunicipios, resumirMunicipioPublico } = await import("../municipios.js");
			const lista = await listarMunicipios({ apenasAtivos: true });
			return Response.json(
				{
					municipios: lista.map(resumirMunicipioPublico),
					padrao: lista.find((m) => m.padrao)?.slug ?? "ipiranga",
					total: lista.length,
				},
				{ headers: edgeCacheHeaders(60, 300, 900) },
			);
		}
		if (path.startsWith("/api/geo/") && (method === "GET" || method === "HEAD")) {
			const slugRaw = decodeURIComponent(path.slice("/api/geo/".length)).replace(/\.json$/i, "");
			const { obterMunicipio } = await import("../municipios.js");
			const { getGeoJsonRegiao } = await import("../geo-municipio.js");
			const mun = await obterMunicipio(slugRaw, { apenasAtivos: false, fallbackPadrao: false });
			if (!mun) {
				return Response.json({ error: "Município não encontrado" }, { status: 404 });
			}
			const geo = getGeoJsonRegiao(mun.codigoIbge);
			if (!geo) {
				return Response.json({ error: "Malha IBGE indisponível para o município" }, { status: 404 });
			}
			return Response.json(geo, {
				headers: edgeCacheHeaders(3600, 86400, 604800),
			});
		}

		// ===== Relatos rápidos de moradores (1 toque: ventania, chuva forte, granizo, passou ao lado) =====
		if (path === "/api/relatos-tempo" && (method === "GET" || method === "HEAD")) {
			const { obterMunicipio } = await import("../municipios.js");
			const mun = await obterMunicipio(url.searchParams.get("cidade"), { fallbackPadrao: true });
			const slug = mun?.slug ?? "ipiranga";
			const { lerResumoRelatosTempo } = await import("../db.js");
			const agora = Date.now();
			const [ultimas3h, ultimas24h] = await Promise.all([
				lerResumoRelatosTempo(agora - 3 * 3600_000, slug),
				lerResumoRelatosTempo(agora - 24 * 3600_000, slug),
			]);
			return Response.json(
				{ municipio: slug, ultimas3h, ultimas24h, timestamp: agora },
				{
					headers: edgeCacheHeaders(15, 30, 120),
				},
			);
		}
		if (path === "/api/relatos-tempo" && method === "POST") {
			const ip = getClientIp(req);
			const { allowed, retryAfter } = checkRateLimitScope(ip, 10, "relatos");
			if (!allowed) {
				return new Response(
					JSON.stringify({ error: "Muitas solicitações, aguarde um pouco", retryAfter }),
					{
						status: 429,
						headers: {
							"Content-Type": "application/json",
							"Retry-After": String(retryAfter),
						},
					},
				);
			}
			try {
				const body = (await getReqJson(req)) as {
					tipo?: string;
					bairro?: string;
					municipio?: string;
					lat?: number | null;
					lon?: number | null;
					sessionId?: string;
				};
				const tipo = String(body?.tipo ?? "");
				const TIPOS_VALIDOS = new Set([
					"ventania",
					"chuva_forte",
					"granizo",
					"passou_ao_lado",
				]);
				if (!TIPOS_VALIDOS.has(tipo)) {
					return new Response(JSON.stringify({ error: "Tipo de relato inválido" }), {
						status: 400,
						headers: { "Content-Type": "application/json" },
					});
				}
				const bairro = String(body?.bairro ?? "")
					.replace(/[^\p{L}\p{N}\s'()-]/gu, "")
					.trim()
					.slice(0, 50);
				const { obterMunicipio } = await import("../municipios.js");
				const mun = await obterMunicipio(
					body?.municipio ?? url.searchParams.get("cidade"),
					{ fallbackPadrao: true },
				);
				const municipioSlug = mun?.slug ?? "ipiranga";
				const { createHash } = await import("node:crypto");
				const sessionKey = `${ip}|${municipioSlug}|${String(body?.sessionId ?? "").slice(0, 64)}`;
				const sessionHash = createHash("sha256")
					.update(sessionKey)
					.digest("hex")
					.slice(0, 24);
				const agora = Date.now();
				// Cruza o horário do relato + localidade escolhida (sem GPS) com o último
				// estado de radar em cache — ZERO decodificação extra de PNG na Vercel.
				const weatherState =
					getCachedWeatherState() ?? (await loadWeatherState(3 * 60 * 60_000).catch(() => null));
				const { cruzarRelatoComRadar } = await import("../convective-indices.js");
				const cruzamentoRadar = cruzarRelatoComRadar(
					weatherState,
					agora,
					{
						lat: typeof body?.lat === "number" ? body.lat : null,
						lon: typeof body?.lon === "number" ? body.lon : null,
					},
					mun ? { lat: mun.lat, lon: mun.lon, bbox: mun.bbox } : null,
				);
				const { lerResumoRelatosTempo, salvarRelatoTempo } = await import("../db.js");
				const res = await salvarRelatoTempo(
					tipo as import("../db.js").TipoRelatoTempo,
					bairro,
					sessionHash,
					agora,
					cruzamentoRadar,
					municipioSlug,
				);
				const [ultimas3h, ultimas24h] = await Promise.all([
					lerResumoRelatosTempo(agora - 3 * 3600_000, municipioSlug),
					lerResumoRelatosTempo(agora - 24 * 3600_000, municipioSlug),
				]);
				return Response.json(
					{
						status: res.duplicado ? "duplicado" : "ok",
						municipio: municipioSlug,
						saved: res.saved,
						duplicado: res.duplicado,
						cruzamentoRadar,
						ultimas3h,
						ultimas24h,
						timestamp: agora,
					},
					{ status: res.duplicado ? 200 : 201 },
				);
			} catch (err: unknown) {
				const errMsg = err instanceof Error ? err.message : String(err);
				logger.warn("Relato tempo inválido", { error: errMsg });
				return new Response(JSON.stringify({ error: "Requisição inválida" }), {
					status: 400,
					headers: { "Content-Type": "application/json" },
				});
			}
		}
		// ===== Painel Admin (só o dono) =====
		if (path === "/api/admin/login" && method === "POST") {
			// Rate limit dedicado de login (5/min por IP), além do escopo
			// "admin" (20/min): corta rajadas de brute force. O atraso fixo
			// de 1.2s abaixo desacelera tentativas distribuídas.
			// Compartilhado (Turso): medido em 26/09/2026 — 12 logins errados em
			// PARALELO passavam 10 vezes (o Map por instância vê poucas
			// tentativas cada). O atraso de 1,2s abaixo não serializa sob
			// concorrência.
			const { allowed, retryAfter } = await checkRateLimitShared(
				getClientIp(req),
				5,
				"login",
			);
			if (!allowed) {
				return new Response(
					JSON.stringify({ error: "Too many requests", retryAfter }),
					{
						status: 429,
						headers: {
							"Content-Type": "application/json",
							"Retry-After": String(retryAfter),
						},
					},
				);
			}
			const {
				adminConfigured,
				adminEmail,
				createSessionToken,
				sessionCookie,
				verifyPassword,
			} = await import("../admin.js");
			if (!adminConfigured()) {
				// Mensagem genérica: "Admin não configurado" confirmava ao
				// visitante que existe painel e que falta configurar
				// (achado pentest 26/09/2026).
				return new Response(
					JSON.stringify({ error: "Serviço indisponível" }),
					{ status: 503, headers: { "Content-Type": "application/json" } },
				);
			}
			const body = (await getReqJson(req)) as {
				email?: string;
				password?: string;
			};
			const ok =
				String(body?.email ?? "").toLowerCase() ===
					adminEmail().toLowerCase() &&
				verifyPassword(
					String(body?.password ?? ""),
					loadConfig().adminPasswordHash,
				);
			// Atraso fixo anti brute-force (serverless não tem memória de
			// tentativas entre instâncias — o atraso uniformiza a força).
			await new Promise((r) => setTimeout(r, 1200));
			if (!ok) {
				return new Response(
					JSON.stringify({ error: "Credenciais inválidas" }),
					{ status: 401, headers: { "Content-Type": "application/json" } },
				);
			}
			// 2FA (26/09/2026): com passkey cadastrada a senha não abre sessão —
			// ela prova o 1º fator e o navegador segue para a passkey.
			const {
				passkeyRequired,
				createPendingToken,
				pendingCookie,
			} = await import("../admin.js");
			if (await passkeyRequired()) {
				const pend = await createPendingToken();
				return new Response(JSON.stringify({ status: "passkey_required" }), {
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"Set-Cookie": pendingCookie(pend),
					},
				});
			}
			const token = await createSessionToken();
			return new Response(JSON.stringify({ status: "ok" }), {
				status: 200,
				headers: {
					"Content-Type": "application/json",
					"Set-Cookie": sessionCookie(token),
				},
			});
		}
		if (path === "/api/admin/logout" && method === "POST") {
			const {
				clearSessionCookie,
				getSessionTokenFromCookie,
				revokeAllSessions,
				verifySessionToken,
			} = await import("../admin.js");
			// Revoga de verdade: só incrementa a epoch (que invalida todo token
			// emitido antes) quando veio uma sessão VÁLIDA — assim um POST
			// anônimo não derruba a sessão do dono, e um logout real mata o
			// token copiado em outro dispositivo (achado pentest 26/09/2026:
			// antes o logout só limpava o cookie e o token valia 30 dias).
			const tokenAtual = getSessionTokenFromCookie(getHeader(req, "cookie"));
			if (tokenAtual && (await verifySessionToken(tokenAtual))) {
				await revokeAllSessions().catch((err: unknown) => {
					logger.warn("Falha ao revogar sessões no logout", {
						error: err instanceof Error ? err.message : String(err),
					});
				});
			}
			return new Response(JSON.stringify({ status: "ok" }), {
				status: 200,
				headers: {
					"Content-Type": "application/json",
					"Set-Cookie": clearSessionCookie(),
				},
			});
		}
		if (path === "/api/admin/me" && method === "GET") {
			const {
				adminConfigured,
				adminEmail,
				getSessionTokenFromCookie,
				verifySessionToken,
			} = await import("../admin.js");
			const token = getSessionTokenFromCookie(getHeader(req, "cookie"));
			const authed = await verifySessionToken(token);
			return Response.json({
				authed,
				// Não expor "admin existe" para quem não está autenticado
				// (achado pentest: recon via /api/admin/me sem auth).
				configured: authed ? adminConfigured() : false,
				email: authed ? adminEmail() : null,
				timestamp: Date.now(),
			});
		}
		if (path === "/api/admin/stats" && method === "GET") {
			const { getAdminStats, getSessionTokenFromCookie, verifySessionToken } =
				await import("../admin.js");
			const token = getSessionTokenFromCookie(getHeader(req, "cookie"));
			if (!(await verifySessionToken(token))) {
				return new Response(JSON.stringify({ error: "Não autenticado" }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				});
			}
			return Response.json(await getAdminStats());
		}
		// Lista de inscritos nos alertas (para o dono ver QUEM está inscrito —
		// host do push service + datas; ajuda a separar visitantes reais das
		// inscrições sintéticas de teste). Autenticado como o resto do admin.
		if (path === "/api/admin/push-subscriptions" && method === "GET") {
			const { getSessionTokenFromCookie, verifySessionToken } = await import("../admin.js");
			const token = getSessionTokenFromCookie(getHeader(req, "cookie"));
			if (!(await verifySessionToken(token))) {
				return new Response(JSON.stringify({ error: "Não autenticado" }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				});
			}
			const { listPushSubscriptionsMeta } = await import("../push.js");
			return Response.json({
				subscriptions: await listPushSubscriptionsMeta(),
			});
		}
		// ===== WebAuthn (impressão digital / passkey) =====
		const authOk = await (async () => {
			const { getSessionTokenFromCookie, verifySessionToken } = await import("../admin.js");
			return await verifySessionToken(
				getSessionTokenFromCookie(getHeader(req, "cookie")),
			);
		})();
		if (path === "/api/admin/webauthn/register/begin" && method === "POST") {
			if (!authOk) {
				return new Response(JSON.stringify({ error: "Não autenticado" }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				});
			}
			const { webauthnRegisterBegin } = await import("../admin.js");
			const out = await webauthnRegisterBegin(getHeader(req, "host"));
			if (!out) {
				return new Response(
					JSON.stringify({ error: "WebAuthn indisponível" }),
					{ status: 500, headers: { "Content-Type": "application/json" } },
				);
			}
			return Response.json(out);
		}
		if (path === "/api/admin/webauthn/register/complete" && method === "POST") {
			if (!authOk) {
				return new Response(JSON.stringify({ error: "Não autenticado" }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				});
			}
			const { webauthnRegisterComplete } = await import("../admin.js");
			const out = await webauthnRegisterComplete(
				await getReqJson(req),
				getHeader(req, "origin"),
			);
			if (!out.ok) {
				logger.warn("WebAuthn register/complete falhou", {
					error: String((out as { error?: string }).error ?? ""),
				});
				return Response.json(
					{ error: "Falha no cadastro da passkey" },
					{ status: 400 },
				);
			}
			return Response.json(out);
		}
		if (path === "/api/admin/webauthn/login/begin" && method === "POST") {
			const {
				webauthnLoginBegin,
				twoFactorRequired,
				verifyPendingToken,
				getPendingTokenFromCookie,
			} = await import("../admin.js");
			// No modo padrão a passkey é o SEGUNDO fator: sem a senha antes
			// (cookie curto mi_admin_2fa) ela não inicia. Sem isso, a passkey
			// sozinha abriria sessão e o 2FA seria decorativo.
			const pend = getPendingTokenFromCookie(getHeader(req, "cookie"));
			if (twoFactorRequired() && !verifyPendingToken(pend)) {
				return new Response(
					JSON.stringify({ error: "Informe e-mail e senha antes da passkey" }),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);
			}
			const out = await webauthnLoginBegin(getHeader(req, "host"));
			if (!out) {
				return new Response(
					JSON.stringify({ error: "Nenhuma passkey registrada" }),
					{ status: 404, headers: { "Content-Type": "application/json" } },
				);
			}
			return Response.json(out);
		}
		if (path === "/api/admin/webauthn/login/complete" && method === "POST") {
			const { sessionCookie, webauthnLoginComplete } = await import("../admin.js");
			const out = await webauthnLoginComplete(
				await getReqJson(req),
				getHeader(req, "origin"),
			);
			if (!out.ok || !out.token) {
				// Mensagem genérica: `out.error` podia trazer texto de biblioteca
				// (achado pentest 26/09/2026).
				logger.warn("WebAuthn login/complete falhou", {
					error: out.error,
				});
				return new Response(
					JSON.stringify({ error: "Falha na autenticação" }),
					{
						status: 400,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			const { clearPendingCookie } = await import("../admin.js");
			const headers = new Headers({ "Content-Type": "application/json" });
			headers.append("Set-Cookie", sessionCookie(out.token));
			// o token do 1º fator morre aqui (a passkey já cumpriu o papel)
			headers.append("Set-Cookie", clearPendingCookie());
			return new Response(JSON.stringify({ status: "ok" }), {
				status: 200,
				headers,
			});
		}
	// Rotas de admin/WebAuthn e push: extraídas para módulos próprios (01/10/2026).
	const ctx = { req, path, method, url };
	const respAdmin = await handleAdminRoutes(ctx);
	if (respAdmin) return respAdmin;
	const respPush = await handlePushRoutes(ctx);
	if (respPush) return respPush;

		if (path === "/api/stats/daily" || path === "/api/stats") {
			return Response.json(
				{
					daily: await getDailyStatsSummary(),
					timestamp: Date.now(),
				},
				{ headers: edgeCacheHeaders(30, 60, 300) },
			);
		}
		// /api/telemetry (HEAD/GET de ping + POST com rtt/tipo de conexão) e o
		// /api/telemetry/stats eram o teste de provedor/ISP do visitante —
		// removidos em 22/09/2026 junto com as operadoras. O /api/track
		// (acessos/instalações/sessões) é outra coisa e continua.
		// Static file fallback for local Bun runtime
		if (typeof Bun !== "undefined" && typeof Bun.file === "function") {
			const staticPath = `${import.meta.dir}/public${path === "/" ? "/index.html" : path}`;
			const staticFile = Bun.file(staticPath);
			if (await staticFile.exists()) {
				return new Response(staticFile);
			}
		}

		return new Response("Not found", { status: 404 });
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error("API error", {
			path,
			error: msg,
			stack: err instanceof Error ? err.stack : undefined,
		});
		// Nunca vazar mensagens internas (stack/paths de arquivos) pro cliente
		// (achado pentest: catch devolvia {error: msg} em 500).
		return new Response(JSON.stringify({ error: "Erro interno" }), {
			status: 500,
			headers: { "Content-Type": "application/json" },
		});
	}
}

