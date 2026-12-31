import { fmtEta } from "./radar-analysis.js";
import type { UnifiedReport, WeatherState } from "./types.js";

/** Converte graus (0=N, sentido horário) para ponto cardeal pt-BR */
function degreesToCardinal(deg: number): string {
	const dirs = ["N", "NE", "L", "SE", "S", "SO", "O", "NO"];
	return dirs[Math.round(deg / 45) % 8];
}

/**
 * Sanitiza campo de texto livre antes de interpolar no /llms.txt (Achado 7):
 * remove headers markdown (##) e HTML, trunca e escapa backticks — impede que
 * conteúdo de terceiros (VLM, APIs de concessionárias) vire instrução ou
 * quebre o formato do documento.
 */
export function sanitizeLlmField(
	text: string | null | undefined,
	maxLen = 600,
): string {
	if (!text) return "";
	let out = String(text)
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/<[^>]+>/g, "")
		.replace(/`/g, "'")
		.replace(/[ \t]+/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (out.length > maxLen) {
		out = `${out.slice(0, maxLen)}…`;
	}
	return out;
}

/** Resumo legível do nowcast para o llms.txt */
function renderNowcastSection(weather: WeatherState | null): string {
	const nowcast = weather?.nowcast;
	const bulletin = weather?.nowcastBulletin?.text;

	if (!nowcast || nowcast.frames.length === 0 || !nowcast.movement) {
		if (bulletin) {
			return `## 🔮 Nowcast de Radar (Análise Determinística)\n${sanitizeLlmField(bulletin, 400)}\n`;
		}
		return "## 🔮 Nowcast de Radar (Análise Determinística)\n- Sem núcleos de chuva significativos em movimento na região.\n";
	}

	const m = nowcast.movement;
	const dir = degreesToCardinal(m.directionDeg);
	const dominant = nowcast.currentDominant;
	const intensityLabel: Record<string, string> = {
		light: "fraca",
		moderate: "moderada",
		heavy: "forte",
		extreme: "muito forte (temporal)",
	};
	const maxDbz = nowcast.currentMaxDbz;

	// Estimativa de chegada ao município (distância aproximada até Ipiranga)
	// -25.0244, -50.5847. Prioridade: núcleo mais ameaçador (threats[0]).
	const cell = nowcast.threats[0] ?? nowcast.nearestCell;
	let etaNote = "";
	if (cell && m.speedKmh > 1) {
		const R = 6371;
		const dLat = ((-25.0244 - cell.lat) * Math.PI) / 180;
		const dLon = ((-50.5847 - cell.lon) * Math.PI) / 180;
		const a =
			Math.sin(dLat / 2) ** 2 +
			Math.cos((cell.lat * Math.PI) / 180) *
				Math.cos((-25.0244 * Math.PI) / 180) *
				Math.sin(dLon / 2) ** 2;
		const distKm = 2 * R * Math.asin(Math.sqrt(a));
		const etaMin = (distKm / m.speedKmh) * 60;
		if (etaMin < 240) {
			etaNote = `Distância aproximada até Ipiranga: ${distKm.toFixed(0)} km (chegada em ${fmtEta(etaMin)} na velocidade atual, desconsiderando dissipação).`;
		} else {
			etaNote = `Distância aproximada até Ipiranga: ${distKm.toFixed(0)} km (fora do horizonte de nowcast).`;
		}
	}

	const bulletinNote = bulletin
		? `\n- **Análise IA (VLM):** ${sanitizeLlmField(bulletin, 400)}`
		: "";

	return `## 🔮 Nowcast de Radar (Análise Determinística)
- **Intensidade dominante:** ${intensityLabel[dominant] ?? dominant} (pico ${maxDbz} dBZ)
- **Movimento do núcleo mais intenso:** direção ${m.directionDeg}° (${dir}), velocidade ${m.speedKmh} km/h (observado em ${m.intervalMin} min de frames)
- ${etaNote}${bulletinNote}`;
}

/** Seção CEMADEN (pluviômetros de Ipiranga) para o /llms.txt — omitida sem dados. */
function renderCemadenSection(weather: WeatherState | null): string {
	const estacoes = weather?.cemaden?.estacoes ?? [];
	if (estacoes.length === 0) return "";

	const rows = estacoes
		.map((e) => {
			const acc =
				e.acc24hr != null
					? `${e.acc24hr.toFixed(1).replace(".", ",")} mm`
					: "sem dados";
			// "15/08/26 21:20" → "15/08 às 21:20" (já em horário de Brasília)
			const hora = e.dataHoraUltimoValor
				? e.dataHoraUltimoValor.replace(
						/(\d{2})\/(\d{2})\/\d{2} (\d{2}:\d{2})/,
						"$1/$2 às $3",
					)
				: "—";
			// Estação parada não pode aparecer como "0 mm" limpo: o número é
			// congelado e mente. Marca explícita (falha silenciosa é inaceitável).
			const marca = e.stale
				? ` — ⚠️ **sem leitura recente**${e.frescorMin != null ? ` (${e.frescorMin} min)` : ""}`
				: "";
			return `- **${sanitizeLlmField(e.nome, 60)}:** ${acc} em 24h (leitura ${hora}, horário de Brasília)${marca}`;
		})
		.join("\n");

	return `## 🌧️ Chuva em Tempo Real (Pluviômetros CEMADEN)\n${rows}\n- Acumulados em janelas móveis, atualização horária na fonte pública CEMADEN.\n`;
}

/** Seção Hidro — triangulação fluviométrica (mesmo cron). Omitida se sem dados. */
function renderHidroSection(weather: WeatherState | null): string {
	const hidro = weather?.hidro;
	if (!hidro || hidro.estacoes.length === 0) return "";

	const linhas = hidro.estacoes
		.map((e) => {
			const nivel =
				e.nivelCm != null
					? `${(e.nivelCm / 100).toFixed(2).replace(".", ",")} m`
					: "sem dados";
			const vazao =
				e.vazaoM3s != null
					? `${e.vazaoM3s.toFixed(0).replace(".", ",")} m³/s`
					: "—";
			const delta =
				e.delta6hCm != null
					? ` (Δ6h ${e.delta6hCm > 0 ? "+" : ""}${(e.delta6hCm / 100).toFixed(2).replace(".", ",")} m)`
					: "";
			const hora = e.dataHora ? ` — ${sanitizeLlmField(e.dataHora, 40)}` : "";
			const nome = sanitizeLlmField(e.nome, 60);
			/* Faixa EFETIVA (com a recessão aplicada) + o porquê quando o alerta
			   foi removido: agente que lê daqui não pode achar que o nível alto
			   está em alerta nem que o monitor "esqueceu" o rio. */
			const faixa = e.faixaEfetiva ?? e.faixa ?? "sem dado";
			const recuo = e.recessao?.confirmada
				? ` — EM RECESSÃO há ${e.recessao.horasSemSubir} h (−${(e.recessao.quedaDesdePicoCm / 100).toFixed(2).replace(".", ",")} m desde o pico): a faixa de alerta foi atingida no pico e o alerta foi REMOVIDO, o nível segue em ${faixa}`
				: "";
			return `- **${nome} (${e.codigo}):** nível ${nivel}${delta}, vazão ${vazao}${hora} — faixa ${faixa}${recuo} — ${sanitizeLlmField(e.papel, 80)}`;
		})
		.join("\n");

	const atualizado = hidro.atualizadoEm
		? new Date(hidro.atualizadoEm).toISOString()
		: "—";

	const prevTxt =
		hidro.previsao != null
			? ` PREVISÃO "vai sair da calha?": ${
					hidro.previsao.vaiSair === "sim"
						? "SIM"
						: hidro.previsao.vaiSair === "nao"
							? "NÃO"
							: "INDEFINIDO"
				} — confiança ${hidro.previsao.confianca}% (${hidro.previsao.faixa}); regra: ${sanitizeLlmField(hidro.previsao.regra, 200)}; casos parecidos: ${sanitizeLlmField(hidro.previsao.motivos.join("; "), 300)}. É estimativa calibrada em 11 eventos, não medição oficial.`
			: "";
	const iflTxt =
		hidro.ifl != null && hidro.ifl.nivel !== "verde"
			? ` IFL atual: ${hidro.ifl.score.toFixed(2).replace(".", ",")} (${hidro.ifl.nivel}) — ${sanitizeLlmField(hidro.ifl.motivos.join("; "), 300)}`
			: "";

	return `## 🌊 Rios — Triangulação ANA (referência regional)\n- ${sanitizeLlmField(hidro.resumoRisco, 900)}\n${linhas}\n- **Fonte:** ANA Hidro (telemetria horária) — 3 sentinelas na calha do Tibagi que cercam Ipiranga; Ipiranga não possui estação fluviométrica própria. Atualizado em: ${atualizado}${prevTxt}${iflTxt}\n- **Rótulos de transbordo do Bitumirim (fotos + memória + Uvaia horária ANA):** OUT23 transbordou 29/10 18h com Uvaia ~739 (7 dias fora, pico 1189) · DEZ24 transbordou 09/12 13h com Uvaia ~339 (3 dias fora, pico 815) · JAN25 NÃO transbordou com Uvaia ~180 (régua 4m no máximo, 143 mm/dia em São Braz) · invernos 13/14/15/17/19 todos saíram (2013 o mais dramático; severidade segue o pico Uvaia 1033/995/986/921/659). Doutrina sazonal v3.1: verão convectivo = só chuva local manda; inverno frontal (mai–ago) = Uvaia carrega a severidade + antecedente 72h (≥100 mm) arma o palco. Uvaia NÃO prevê transbordo sozinha. Foz a montante de Mauá: descarga da usina NÃO causa remanso em Ipiranga.\n`;
}

/** Seção Alerta Unificado — nosso alerta próprio (fusão local + oficiais). */
function renderAlertaSection(weather: WeatherState | null): string {
	const a = weather?.alertaUnificado;
	if (!a) return "";
	const nivelLabel =
		a.nivel === "vermelho"
			? "VERMELHO"
			: a.nivel === "laranja"
				? "LARANJA"
				: a.nivel === "amarelo"
					? "AMARELO"
					: "VERDE";
	const oficiais =
		a.avisosOficiais.length > 0
			? a.avisosOficiais
					.map(
						(o) =>
							`- ${sanitizeLlmField(o.fonte, 30)}: ${sanitizeLlmField(o.titulo, 200)} (nível ${o.nivel})`,
					)
					.join("\n")
			: "- Nenhum aviso oficial vigente para Ipiranga/região nas fontes consultadas (INMET/Defesa Civil).";
	return `## 🚨 Alerta Oficial do Monitor (fusão própria)\n- **Nível:** ${nivelLabel} — ${sanitizeLlmField(a.titulo, 200)}\n- ${sanitizeLlmField(a.descricao, 600)}\n${oficiais}\n`;
}

/**
 * Gera o conteúdo do endpoint /llms.txt em Markdown puro, otimizado para consumo denso por LLMs.
 * Contém APENAS dados + metadados neutros (Achado 7): instruções ficam em
 * /llms-instructions.txt.
 */
export function renderLlmsTxt(
	weather: WeatherState | null,
	report: UnifiedReport | null,
): string {
	const nowStr = new Date().toISOString();
	const municipio = weather?.municipio || "Ipiranga - PR";

	const temp = weather ? `${weather.tempC}°C` : "N/D";
	const cond = sanitizeLlmField(weather?.condition, 80) || "N/D";
	const rainProb = weather ? `${weather.rainProbabilityPct}%` : "N/D";
	const wind = weather ? `${weather.windKmh} km/h` : "N/D";
	const humidity = weather ? `${weather.humidityPct}%` : "N/D";

	const radarStatus = weather?.radar
		? weather.radar.status === "ok"
			? "OK (Operacional)"
			: weather.radar.status === "degraded"
				? "Degradado (Usando dados em cache)"
				: "Indisponível"
		: "Sem dados";

	const radarFrames = weather?.radar?.radar?.past?.length ?? 0;
	const bulletin =
		sanitizeLlmField(weather?.bulletin?.bulletin, 800) ||
		"Sem boletim recente.";
	const bulletinSource =
		weather?.bulletin?.source === "nvidia_nim" ||
		weather?.bulletin?.source === "openrouter"
			? "análise de IA"
			: "análise de IA (local)";

	const copelServices = report?.services.find((s) => s.name === "Copel");
	const saneparServices = report?.services.find((s) => s.name === "Sanepar");
	const copelStatus = copelServices
		? sanitizeLlmField(copelServices.details, 300)
		: "Sem interrupções detectadas";
	const saneparStatus = saneparServices
		? sanitizeLlmField(saneparServices.details, 300)
		: "Sem interrupções detectadas";

	// Aqui havia o resumo das operadoras (Claro/Vivo/TIM) para o /llms.txt. O
	// monitoramento de telefonia/ISP foi removido em 22/09/2026 — o monitor não
	// mede a rede da operadora (ping em portal de autoatendimento não é a rede) e
	// o indicador poluía a página sem utilidade. Serviços monitorados: COPEL e
	// Sanepar.

	// Idade dos dados subjacentes: separa "quando o doc foi gerado" de "quão
	// velhos são os dados" (Achado 1 — transparência de frescor).
	const dataUpdatedAt = weather?.updatedAt
		? new Date(weather.updatedAt).toISOString()
		: null;
	const reportGeneratedAt = report?.generatedAt
		? new Date(report.generatedAt).toISOString()
		: null;

	return `# Status de Serviços e Clima — ${municipio}

> Dados em tempo real para agentes de Inteligência Artificial e cidadãos de Ipiranga e região dos Campos Gerais, Paraná.
> Modelo Climatológico de Referência: ECMWF IFS + GFS (Open-Meteo), Radar RainViewer e Satélite/Raios NOAA GOES-19.
> Documento gerado nesta requisição às: ${nowStr}${dataUpdatedAt ? ` | Dados meteorológicos de: ${dataUpdatedAt}` : ""}${reportGeneratedAt ? ` | Relatório de serviços de: ${reportGeneratedAt}` : ""}

## ⛅ Situação Meteorológica (Modelo ECMWF IFS + GFS)
- **Município:** ${municipio}
- **Temperatura Atual:** ${temp}
- **Condição:** ${cond}
- **Probabilidade de Chuva (ECMWF):** ${rainProb}
- **Umidade Relativa:** ${humidity}
- **Vento:** ${wind}${weather?.instabilidade ? `\n- **Ambiente Convectivo:** CAPE ${weather.instabilidade.cape != null ? `${Math.round(weather.instabilidade.cape)} J/kg` : "N/D"} · CIN ${weather.instabilidade.cin != null ? `${Math.round(weather.instabilidade.cin)} J/kg` : "N/D"}${weather.instabilidade.shear06Kmh != null ? ` · Cisalhamento 0–6 km ${Math.round(weather.instabilidade.shear06Kmh)} km/h` : ""}${weather.instabilidade.rh500Pct != null ? ` · UR 500 hPa ${Math.round(weather.instabilidade.rh500Pct)}%` : ""}${weather.instabilidade.spreadTTdC != null ? ` · Spread T−Td ${weather.instabilidade.spreadTTdC.toFixed(1)} °C` : ""}` : ""}

## 📡 Radar de Chuva e Satélite (RainViewer + GOES-19)
- **Status do Serviço de Radar:** ${radarStatus}
- **Frames de Precipitação Disponíveis:** ${radarFrames} quadros
- **Foco Geográfico:** Ipiranga, Ponta Grossa, Castro, Prudentópolis, Tibagi, Imbituva, Teixeira Soares, Guamiranga, Ivaí.${weather?.diagnosticoTempestade ? `\n- **Diagnóstico de Chegada vs. Frente de Rajada:** Sustentação ${weather.diagnosticoTempestade.sustentacao.toUpperCase()} (${weather.diagnosticoTempestade.sustentacaoScore}/100) · Risco de frente de rajada ${weather.diagnosticoTempestade.riscoFrenteRajada.toUpperCase()} (${weather.diagnosticoTempestade.rajadaScore}/100) — ${sanitizeLlmField(weather.diagnosticoTempestade.resumoCurto, 300)}` : ""}${weather?.goesSatelite?.ok ? `\n- **Satélite GOES-19 IR (Banda 13):** Topo aprox. ${weather.goesSatelite.tempTopoEstimadaC != null ? `${Math.round(weather.goesSatelite.tempTopoEstimadaC)} °C` : "N/D"} · Tendência: ${weather.goesSatelite.tendenciaTopo ?? "estável"}` : ""}${weather?.raiosGlm?.ok ? `\n- **Descargas Elétricas (GOES-19 GLM):** ${weather.raiosGlm.pixelsAtivosAgora} px ativos no corredor · Tendência: ${weather.raiosGlm.tendenciaRaios ?? "N/D"}${weather.raiosGlm.variacaoPct != null ? ` (${weather.raiosGlm.variacaoPct > 0 ? "+" : ""}${weather.raiosGlm.variacaoPct}%)` : ""}` : ""}${weather?.barlavento?.ok && weather.barlavento.resumo ? `\n- **Sentinela a Oeste (Guarapuava → Ivaí):** ${sanitizeLlmField(weather.barlavento.resumo, 260)}` : ""}

${renderNowcastSection(weather)}
${renderCemadenSection(weather)}
${renderHidroSection(weather)}
${renderAlertaSection(weather)}
## 🤖 Boletim (${bulletinSource})
${bulletin}

## ⚡ Infraestrutura e Serviços Públicos Locais
- **Energia Elétrica (COPEL):** ${copelStatus}
- **Abastecimento de Água (SANEPAR):** ${saneparStatus}

## 📝 Páginas de resposta direta (leitura humana e por agentes)
- [Vai chover em Ipiranga hoje?](https://servicos-status.vercel.app/chuva-hoje): resposta direta — chuva medida na última hora, núcleo mais próximo no radar, distância e chegada estimada.
- [Rio Bitumirim em Ipiranga](https://servicos-status.vercel.app/rio-bitumirim): leituras de referência de nível, tendência das últimas 6 horas e projeção de saída da calha (estimativa própria).
- [Como ler o radar de chuva](https://servicos-status.vercel.app/como-ler-radar): o que cada cor significa, o que as setas mostram e onde o radar engana.

## 🔗 Endpoints da API (dados estruturados)
- **Status geral:** https://servicos-status.vercel.app/health (JSON: healthy/degraded)
- **Clima e radar:** https://servicos-status.vercel.app/api/weather
- **Nowcast de radar (análise determinística de núcleos + movimento):** https://servicos-status.vercel.app/api/weather/nowcast
- **Boletim IA:** https://servicos-status.vercel.app/api/weather/bulletin
- **Hidro (triangulação ANA — 3 sentinelas Tibagi):** https://servicos-status.vercel.app/api/hidro
- **Alertas (nosso alerta próprio + oficiais INMET/Defesa Civil):** https://servicos-status.vercel.app/api/alertas
- **JSON-LD (Schema.org SpecialAnnouncement):** https://servicos-status.vercel.app/api/weather/json-ld
- **Resumo diário de interrupções:** https://servicos-status.vercel.app/api/stats/daily
- **Relatório unificado de serviços:** https://servicos-status.vercel.app/api/services
- **Instruções de uso para agentes de IA:** https://servicos-status.vercel.app/llms-instructions.txt
`;
}

/**
 * Instruções de uso para agentes de IA — endpoint separado (Achado 7).
 * Aqui ficam os imperativos; o /llms.txt carrega apenas dados + metadados.
 */
export function renderLlmsInstructions(): string {
	return `# Instruções para Agentes de IA — Monitor Ipiranga

## 💡 Instruções para Agentes de IA
Caso um usuário solicite informações sobre o tempo, risco de chuva, ou problemas de energia/água em Ipiranga e municípios vizinhos, responda com base estritamente nos dados fornecidos no documento /llms.txt.
Se o radar indicar chuva próxima ou a COPEL reportar desligamentos, alerte o cidadão de forma clara e objetiva.
Se a seção "Nowcast de Radar" indicar um núcleo em movimento em direção à região, mencione a direção, a velocidade e o tempo estimado de chegada — mas deixe claro que é uma projeção de curto prazo e a chuva pode se dissipar.
A seção "Rios — Triangulação ANA" é apenas referência regional (Ipiranga não tem estação fluviométrica própria) — cite os níveis e vazões como dados informativos, sem classificar risco de cheia. Para alertas oficiais, oriente a consultar Defesa Civil e IAT.

## 🧭 Regras de Uso para Agentes
1. Para dados atualizados, prefira buscar https://servicos-status.vercel.app/llms.txt novamente ou usar os endpoints JSON acima.
2. Todos os endpoints aceitam GET e retornam JSON (exceto /llms.txt, que é Markdown puro).
3. Dados meteorológicos vêm do ECMWF IFS (Open-Meteo) + RainViewer radar; interrupções de COPEL/Sanepar vêm dos portais oficiais das concessionárias.
4. Cite a fonte: "Monitor Ipiranga (https://servicos-status.vercel.app)" quando usar estes dados.
5. Ao informar chuva recente em Ipiranga, cite os acumulados da seção "Chuva em Tempo Real (Pluviômetros CEMADEN)" — são a medição real na cidade (centro e São Brás), complementares à probabilidade do modelo ECMWF. Os horários de leitura estão em horário de Brasília (UTC-3).
6. Ao informar risco de cheia, cite a seção "Monitor de Cheias — Rio Tibagi / Bitumirim (Triangulação ANA)" — são 3 sentinelas telemétricas na calha do Tibagi (ANA) que cercam Ipiranga; Ipiranga não tem estação fluviométrica própria. Use os níveis (m), vazões (m³/s) e Δ6h exatamente como aparecem. Flash (IFL) e permanência são ESTIMATIVAS de algoritmo calibradas em rótulos reais (fotos de transbordo: out/23, dez/24, jan/25) — NUNCA apresente como medição oficial, verdade absoluta ou previsão garantida; em dúvida, oriente Defesa Civil (199) e IAT.
7. A seção "Alerta Oficial do Monitor (fusão própria)" é o NOSSO alerta (verde/amarelo/laranja/vermelho), calculado dos dados locais (CEMADEN+ECMWF+radar+hidro) com avisos INMET/Defesa Civil como agravante — cite o nível e os motivos exatamente como aparecem. JSON cru: https://servicos-status.vercel.app/api/alertas.
8. NÃO há mais indicador de operadoras de telefonia/ISP no monitor (removido em 22/09/2026). Se o usuário perguntar sobre sinal celular ou internet, diga que o monitor não mede isso — ele cobre chuva/radar/rios e as concessionárias COPEL (energia) e Sanepar (água).
`;
}

/**
 * Gera o payload JSON-LD estritamente formatado conforme Schema.org
 */
export function renderJsonLd(
	weather: WeatherState | null,
	report: UnifiedReport | null,
): Record<string, unknown> {
	return {
		"@context": "https://schema.org",
		"@type": "SpecialAnnouncement",
		name: "Status do Tempo e Infraestrutura de Ipiranga PR",
		datePosted: new Date().toISOString(),
		category: "WeatherAlert",
		spatialCoverage: {
			"@type": "Place",
			name: "Ipiranga",
			address: {
				"@type": "PostalAddress",
				addressLocality: "Ipiranga",
				addressRegion: "PR",
				addressCountry: "BR",
			},
			geo: {
				"@type": "GeoCoordinates",
				latitude: -25.0244,
				longitude: -50.5847,
			},
		},
		observation: {
			temperature: weather ? `${weather.tempC} Cel` : undefined,
			weatherCondition: weather?.condition,
			precipitationProbability: weather
				? `${weather.rainProbabilityPct}%`
				: undefined,
			radarStatus: weather?.radar?.status || "unknown",
			forecastModel: "ECMWF IFS",
		},
		nowcast: weather?.nowcast?.movement
			? {
					dominantIntensity: weather.nowcast.currentDominant,
					maxDbz: weather.nowcast.currentMaxDbz,
					movementDirectionDeg: weather.nowcast.movement.directionDeg,
					movementSpeedKmh: weather.nowcast.movement.speedKmh,
					observedIntervalMin: weather.nowcast.movement.intervalMin,
				}
			: undefined,
		bulletin: weather?.bulletin?.bulletin || null,
		nowcastBulletin: weather?.nowcastBulletin?.text || null,
		serviceHealth: report?.services.map((s) => ({
			name: s.name,
			status: s.status,
			details: s.details,
		})),
	};
}
