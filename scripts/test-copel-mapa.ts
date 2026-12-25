import { afterEach, describe, expect, test } from "bun:test";
import { buildUnifiedReport } from "../src/checker.js";
import { checkCopel } from "../src/probes/copel.js";
import type { EventTracker } from "../src/state.js";

const fetchOriginal = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = fetchOriginal;
});

function createMemoryTracker(): EventTracker {
	const seen = new Set<string>();
	return {
		isKnown: (source: string, hash: string) => seen.has(`${source}:${hash}`),
		markKnown: async (source: string, hash: string) => {
			seen.add(`${source}:${hash}`);
		},
	} as EventTracker;
}

describe("Copel mapa RN 1.137: coordenadas, equipes, contingência e CHI", () => {
	test("captura latitude/longitude, equipes de Ipiranga e estágio de contingência", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/contingencia_copel")) {
				return new Response(
					JSON.stringify({
						nivel: "amarelo",
						atualizacao: "2026-12-25 16:58:00+00:00",
					}),
					{ status: 200 },
				);
			}
			return new Response(
				JSON.stringify({
					media_equipes_24h: 332,
					pico_equipes_24h: 883,
					equipes: [
						{ cod_equipe: "PG152", municipio: "IPIRANGA", municipios: ["IPIRANGA"] },
						{ cod_equipe: "PG403", municipio: "IPIRANGA", municipios: ["IPIRANGA", "PALMEIRA"] },
						{ cod_equipe: "CA100", municipio: "CASCAVEL", municipios: ["CASCAVEL"] },
					],
					ocorrencias: [
						{
							id_ocorrencia: "1-26K49933",
							numero_sequencial: "202614306346",
							municipio: "IPIRANGA",
							bairro: "RURAL",
							latitude: -25.02049,
							longitude: -50.70187,
							tipo_principal: "INTERRUPCAO",
							eh_programada: false,
							faixa_duracao: "12h_24h",
							data_inicio: "2026-12-24 13:11:15",
							status_equipe: "Em Execução",
							tem_nds: true,
							qtd_consumidores: 14,
							tipo_evento: "INTERRUPCAO (Confirmado)",
							equipe_id: "PG407",
							previsao_restabelecimento: "2026-12-25 18:00:00",
						},
						{
							id_ocorrencia: "1-26K53603",
							numero_sequencial: "1-26K53603",
							municipio: "IPIRANGA",
							bairro: "RURAL",
							latitude: -25.09492,
							longitude: -50.58119,
							tipo_principal: "EMERGENCIA",
							eh_programada: false,
							faixa_duracao: "1h_3h",
							data_inicio: "2026-12-25 08:35:15",
							status_equipe: "Em Deslocamento",
							tem_nds: false,
							qtd_consumidores: 17,
							tipo_evento: "EMERGENCIA (Não Confirmado)",
							equipe_id: "PG152",
							previsao_restabelecimento: null,
						},
					],
				}),
				{ status: 200 },
			);
		}) as typeof fetch;

		const res = await checkCopel(
			"https://cdn.copel.com/aneel-informacoes/api/portal/mapa_poligonos_data",
			"Ipiranga",
			5000,
			createMemoryTracker(),
		);

		expect(res.consultaOk).toBe(true);
		expect(res.allOutages).toHaveLength(2);
		expect(res.allOutages[0]?.latitude).toBeCloseTo(-25.02049, 5);
		expect(res.allOutages[0]?.longitude).toBeCloseTo(-50.70187, 5);
		expect(res.allOutages[0]?.temNds).toBe(true);
		expect(res.allOutages[1]?.latitude).toBeCloseTo(-25.09492, 5);
		expect(res.allOutages[1]?.temNds).toBe(false);

		expect(res.operacao).toBeDefined();
		expect(res.operacao?.equipesMunicipio).toBe(2);
		expect(res.operacao?.equipesCodigos).toEqual(["PG152", "PG403"]);
		expect(res.operacao?.equipesParana).toBe(3);
		expect(res.operacao?.mediaEquipes24h).toBe(332);
		expect(res.operacao?.picoEquipes24h).toBe(883);
		expect(res.operacao?.estagioOperacao).toBe("Atenção");
		expect(res.operacao?.nivelContingencia).toBe("amarelo");

		const report = await buildUnifiedReport({
			copelOutages: res.allOutages,
			newCopelOutages: res.newOutages,
			saneparInterruptions: [],
			newSaneparInterruptions: [],
			copelConsultaOk: res.consultaOk,
			saneparConsultaOk: true,
			copelOperacao: res.operacao,
			timestamp: Date.now(),
		});
		const copel = report.services.find((s) => s.name === "Copel");
		expect(copel?.data?.operacao).toEqual(res.operacao);
		expect(typeof copel?.data?.chiTotal).toBe("number");
		expect(Number(copel?.data?.chiTotal)).toBeGreaterThan(0);
	});

	test("falha em contingencia_copel não derruba a consulta principal", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/contingencia_copel")) {
				throw new Error("timeout simulado");
			}
			return new Response(
				JSON.stringify({
					equipes: [{ cod_equipe: "PG604", municipio: "IPIRANGA" }],
					ocorrencias: [],
				}),
				{ status: 200 },
			);
		}) as typeof fetch;

		const res = await checkCopel(
			"https://cdn.copel.com/aneel-informacoes/api/portal/mapa_poligonos_data",
			"Ipiranga",
			5000,
			createMemoryTracker(),
		);
		expect(res.consultaOk).toBe(true);
		expect(res.operacao?.equipesMunicipio).toBe(1);
		expect(res.operacao?.estagioOperacao).toBe("Normal");
	});
});
