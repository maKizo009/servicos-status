import { describe, expect, test } from "bun:test";
import { PNG } from "pngjs";
import {
	avaliarSinalFrenteRajada,
	consolidarBarlavento,
} from "../src/barlavento.js";
import {
	avaliarDiagnosticoTempestade,
	calcularCisalhamentoVetorKmh,
	cruzarRelatoComRadar,
	ehCorredorOeste,
} from "../src/convective-indices.js";
import {
	agruparEpisodios,
	resumoDissipacaoPublico,
	type AmostraNucleo,
} from "../src/dissipacao.js";
import {
	amostrarTopoIr,
	classificarTendenciaRaios,
	classificarTendenciaTopoIr,
	contarAtividadeGlm,
	escolherFrameAnterior,
	luminanciaParaTempC,
	parseRealEarthTime,
	realEarthTileUrl,
} from "../src/goes-glm.js";
import {
	analyzeTile,
	associateMovements,
	markDuracao,
	markReversals,
	type FrameAnalysis,
	type RainCell,
} from "../src/radar-analysis.js";

function makePng(
	width: number,
	height: number,
	paint: (x: number, y: number) => [number, number, number, number],
): { data: Buffer; width: number; height: number } {
	const png = new PNG({ width, height });
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const [r, g, b, a] = paint(x, y);
			const idx = (y * width + x) * 4;
			png.data[idx] = r;
			png.data[idx + 1] = g;
			png.data[idx + 2] = b;
			png.data[idx + 3] = a;
		}
	}
	return { data: png.data, width, height };
}

describe("radar multi-frame: segmentação convectiva e assinatura de outflow", () => {
	test("linha de instabilidade com dois núcleos fortes dentro de um escudo moderado gera 2 células distintas", () => {
		// Cor moderada (~25 dBZ): 0077aaff ; cor forte/extrema (~50 dBZ): d91b00ff
		const img = makePng(64, 64, (x, y) => {
			const escudo = x >= 10 && x <= 50 && y >= 10 && y <= 50;
			if (!escudo) return [0, 0, 0, 0];
			const nucleoNorte = x >= 14 && x <= 20 && y >= 14 && y <= 20; // 49 px
			const nucleoSul = x >= 38 && x <= 44 && y >= 38 && y <= 44; // 49 px
			if (nucleoNorte || nucleoSul) return [0xd9, 0x1b, 0x00, 0xff];
			return [0x00, 0x77, 0xaa, 0xff];
		});
		const res = analyzeTile(img, { z: 7, x: 45, y: 73 }, 1, 256);
		expect(res.cells.length).toBe(2);
		expect(res.cells[0].intensity).toBe("extreme");
		expect(res.cells[1].intensity).toBe("extreme");
		expect(res.cells[0].corePixelCount).toBe(49);
		expect(res.cells[0].envelopePixelCount).toBe(41 * 41);
		expect((res.cells[0].ratioConvectivo ?? 1) < 0.1).toBe(true);
	});

	test("markDuracao detecta 5 frames seguidos e sinal de dissipação com outflow", () => {
		const mkCell = (
			lat: number,
			lon: number,
			dbz: number,
			corePx: number,
			envPx: number,
		): RainCell => ({
			intensity: dbz >= 48 ? "extreme" : "heavy",
			pixelCount: corePx,
			corePixelCount: corePx,
			envelopePixelCount: envPx,
			ratioConvectivo: Math.round((corePx / envPx) * 1000) / 1000,
			maxDbz: dbz,
			meanDbz: dbz - 8,
			centroidX: 120,
			centroidY: 120,
			lat,
			lon,
		});
		const base = 1_700_000_000_000;
		const frames: FrameAnalysis[] = [
			{ time: base + 0 * 600_000, maxDbz: 54, coverage: 0.1, cells: [mkCell(-25.1, -51.6, 54, 800, 1200)] },
			{ time: base + 1 * 600_000, maxDbz: 52, coverage: 0.12, cells: [mkCell(-25.1, -51.45, 52, 700, 1400)] },
			{ time: base + 2 * 600_000, maxDbz: 50, coverage: 0.14, cells: [mkCell(-25.1, -51.3, 50, 560, 1650)] },
			{ time: base + 3 * 600_000, maxDbz: 48, coverage: 0.16, cells: [mkCell(-25.1, -51.15, 48, 430, 1900)] },
			{ time: base + 4 * 600_000, maxDbz: 46, coverage: 0.18, cells: [mkCell(-25.1, -51.0, 46, 320, 2200)] },
		];
		for (let i = 1; i < frames.length; i++) {
			associateMovements(frames[i - 1], frames[i]);
		}
		markReversals(frames);
		markDuracao(frames);

		const ultima = frames[4].cells[0];
		expect(ultima.framesVivo).toBe(5);
		expect(ultima.trackedMovement?.deltaDbzJanela).toBe(-8);
		expect(ultima.trackedMovement?.deltaAreaPct).toBe(-60);
		expect(ultima.trackedMovement?.sinalDissipacaoOutflow).toBe(true);
		expect(ultima.trackedMovement?.tendencia).toBe("enfraquecendo");
	});
});

describe("índices convectivos e diagnóstico de frente de rajada", () => {
	test("calcularCisalhamentoVetorKmh calcula diferença vetorial real entre 500 hPa e 925 hPa", () => {
		// Vento de Oeste (270°) a 50 km/h em 500 hPa vs. vento de Leste (90°) a 10 km/h em 925 hPa = 60 km/h
		expect(calcularCisalhamentoVetorKmh(50, 270, 10, 90)).toBe(60);
		// Ventos idênticos = 0 km/h
		expect(calcularCisalhamentoVetorKmh(30, 180, 30, 180)).toBe(0);
		expect(calcularCisalhamentoVetorKmh(null, 270, 10, 90)).toBe(null);
	});

	test("núcleo enfraquecendo com ar seco em 500 hPa, cisalhamento fraco e alerta a oeste = frente_de_rajada", () => {
		const diag = avaliarDiagnosticoTempestade({
			instabilidade: {
				cape: 950,
				cin: 90,
				shear06Kmh: 16,
				rh700Pct: 62,
				rh500Pct: 24,
				spreadTTdC: 11.5,
				windGusts10mKmh: 45,
				validoPara: "2026-12-31T16:00",
				fuso: "America/Sao_Paulo",
				fonte: "Open-Meteo / ECMWF IFS + GFS",
				consultadoEm: Date.now(),
			},
			nowcast: {
				analyzedAt: Date.now(),
				frames: [],
				movement: null,
				currentMaxDbz: 45,
				currentDominant: "heavy",
				nearestCell: null,
				threats: [
					{
						intensity: "heavy",
						kind: "nucleo",
						pixelCount: 400,
						maxDbz: 45,
						meanDbz: 40,
						centroidX: 100,
						centroidY: 100,
						lat: -25.15,
						lon: -51.1,
						distToTargetKm: 55,
						relevanceZone: "alert",
						isolado: false,
						framesVivo: 4,
						tendencia: "enfraquecendo",
						movement: {
							directionDeg: 90,
							speedKmh: 40,
							intervalMin: 10,
							dxPx: 5,
							dyPx: 0,
							fromLat: -25.15,
							fromLon: -51.2,
							toLat: -25.15,
							toLon: -51.1,
							deltaDbz: -5,
							deltaDbzJanela: -9,
							deltaAreaPct: -40,
							sinalDissipacaoOutflow: true,
							tendencia: "enfraquecendo",
						},
						threat: {
							bearingFromTargetDeg: 255,
							radialKmh: -38,
							radialFraction: -0.95,
							approach: "approaching",
							etaMin: 85,
						},
					},
				],
			},
			goesSatelite: {
				ok: true,
				fonte: "GOES-19",
				frameKey: "20261231.192021",
				frameTime: Date.now(),
				previousFrameTime: Date.now() - 1200_000,
				luminanciaAtual: 150,
				luminanciaAnterior: 170,
				deltaLuminancia: -20,
				tempTopoEstimadaC: -36,
				deltaTempTopoC: 10,
				tendenciaTopo: "aquecendo",
			},
			raiosGlm: {
				ok: true,
				fonte: "GLM",
				frameKey: "20261231.192000",
				frameTime: Date.now(),
				previousFrameTime: Date.now() - 900_000,
				pixelsAtivosAgora: 120,
				pixelsAtivosAntes: 300,
				intensidadeAgora: 140,
				intensidadeAntes: 380,
				variacaoPct: -63,
				tendenciaRaios: "caindo",
			},
			barlavento: {
				ok: true,
				atualizadoEm: Date.now(),
				fonte: "Open-Meteo GFS",
				alertaFrenteRajada: true,
				estacoes: [],
				maxRajadaKmh: 52,
				maiorQuedaTemp1hC: -5.2,
				maiorSaltoPressao1hHpa: 1.8,
				resumo: "Frente de rajada detectada a oeste em Guarapuava",
			},
		});
		expect(diag.sustentacao).toBe("baixa");
		expect(diag.riscoFrenteRajada).toBe("alto");
		expect(diag.cenario).toBe("frente_de_rajada");
		expect(diag.fatorSerraEsperanca).toBe(true);
		expect(ehCorredorOeste({ lat: -25.15, lon: -51.1 })).toBe(true);
	});
});

describe("GOES-19 IR e GLM raios (RealEarth)", () => {
	test("parseRealEarthTime e realEarthTileUrl formatam timestamps históricos com underscore", () => {
		const ts = parseRealEarthTime("20261231.192021");
		expect(ts).toBe(Date.UTC(2026, 11, 31, 19, 20, 21));
		const url = realEarthTileUrl("G19-ABI-FD-BAND13", "20261231.192021", 45, 73, 7);
		expect(url).toContain("G19-ABI-FD-BAND13_20261231_192021");
		expect(url).not.toContain("20261231.192021");
	});

	test("amostrarTopoIr e classificarTendenciaTopoIr distinguem esfriamento e aquecimento", () => {
		const frio = makePng(40, 40, () => [220, 220, 220, 255]);
		const quente = makePng(40, 40, () => [180, 180, 180, 255]);
		const lumFrio = amostrarTopoIr(frio, 20, 20, 10)!;
		const lumQuente = amostrarTopoIr(quente, 20, 20, 10)!;
		expect(lumFrio).toBe(220);
		expect(luminanciaParaTempC(lumFrio)).toBeLessThan(-60);
		expect(classificarTendenciaTopoIr(lumFrio - lumQuente)).toBe("esfriando");
		expect(classificarTendenciaTopoIr(lumQuente - lumFrio)).toBe("aquecendo");
	});

	test("contarAtividadeGlm e classificarTendenciaRaios detectam lightning jump e queda", () => {
		const tile = makePng(32, 32, (x, y) =>
			x >= 5 && x < 15 && y >= 5 && y < 15 ? [255, 140, 0, 255] : [0, 0, 0, 0],
		);
		const cnt = contarAtividadeGlm(tile);
		expect(cnt.pixels).toBe(100);
		expect(cnt.intensidade).toBeGreaterThan(100);
		expect(classificarTendenciaRaios(200, 100, 280, 120).tendenciaRaios).toBe("saltando");
		expect(classificarTendenciaRaios(80, 220, 90, 280).tendenciaRaios).toBe("caindo");
		expect(classificarTendenciaRaios(0, 0, 0, 0).tendenciaRaios).toBe("sem_raios");
	});

	test("escolherFrameAnterior escolhe o quadro mais próximo do intervalo alvo", () => {
		const t0 = Date.UTC(2026, 11, 31, 19, 0, 0);
		const frames = [0, 10, 20, 30].map((m) => ({
			key: `k${m}`,
			time: t0 + m * 60_000,
		}));
		expect(escolherFrameAnterior(frames, 20, 10, 40)?.key).toBe("k10");
	});
});

describe("sentinela a barlavento e histórico Serra da Esperança", () => {
	test("detecta frente de rajada por rajada seca, queda térmica e salto de pressão", () => {
		expect(
			avaliarSinalFrenteRajada({
				rajadaKmh: 46,
				chuva1hMm: 1.2,
				deltaTemp1hC: -1,
				deltaPressao1hHpa: 0.4,
			}).sinal,
		).toBe(true);
		expect(
			avaliarSinalFrenteRajada({
				rajadaKmh: 22,
				chuva1hMm: 0,
				deltaTemp1hC: -4.2,
				deltaPressao1hHpa: 1.6,
			}).sinal,
		).toBe(true);
		expect(
			avaliarSinalFrenteRajada({
				rajadaKmh: 20,
				chuva1hMm: 0,
				deltaTemp1hC: -0.5,
				deltaPressao1hHpa: 0.2,
			}).sinal,
		).toBe(false);

		const cons = consolidarBarlavento(
			[
				{
					cidade: "Guarapuava",
					fonte: "Open-Meteo GFS",
					lat: -25.39,
					lon: -51.46,
					distanciaIpirangaKm: 98,
					tempC: 22,
					deltaTemp1hC: -5.0,
					pressaoHpa: 902,
					deltaPressao1hHpa: 1.5,
					ventoKmh: 30,
					rajadaKmh: 51,
					ventoDirDeg: 260,
					chuva1hMm: 2.0,
					sinalFrenteRajada: true,
					motivo: "rajada forte de 51 km/h · queda térmica de -5,0 °C/h",
				},
			],
			"Open-Meteo GFS",
		);
		expect(cons.alertaFrenteRajada).toBe(true);
		expect(cons.resumo).toContain("Guarapuava");
	});

	test("resumoDissipacaoPublico separa episódios vindos do quadrante oeste", () => {
		const mk = (tMin: number, lon: number, distKm: number, dbz: number): AmostraNucleo => ({
			medidoEm: 1_700_000_000_000 + tMin * 60_000,
			lat: -25.1,
			lon,
			distKm,
			maxDbz: dbz,
			intensity: dbz >= 48 ? "extreme" : "heavy",
			kind: "nucleo",
			isolado: false,
			framesVivo: 3,
			deltaDbz: 0,
			tendencia: "enfraquecendo",
			approach: "approaching",
			etaMin: 60,
			zona: "watch",
			nivel: "amarelo",
			chuva1hMm: 0,
			chuva6hMm: 0,
		});
		const eps = agruparEpisodios([
			mk(0, -51.3, 80, 52),
			mk(10, -51.1, 60, 44), // perdeu 8 dBZ vindo do oeste
		]);
		const pub = resumoDissipacaoPublico(eps, 30);
		expect(pub.episodiosOeste).toBe(1);
		expect(pub.pctOesteEnfraqueceu).toBe(100);
	});
});

describe("cruzamento de relato de morador com horário e imagem de radar", () => {
	const baseTs = Date.UTC(2026, 11, 31, 19, 0, 0);

	const mkState = (frameTs: number) => ({
		radar: { radar: { past: [{ time: Math.floor(frameTs / 1000) }] } },
		nowcast: {
			analyzedAt: frameTs + 60_000,
			frames: [
				{
					time: frameTs,
					maxDbz: 49,
					coverage: 0.15,
					cells: [
						{
							intensity: "extreme" as const,
							pixelCount: 300,
							maxDbz: 49.4,
							meanDbz: 41,
							centroidX: 100,
							centroidY: 100,
							lat: -25.12,
							lon: -50.70,
						},
					],
				},
			],
			movement: null,
			currentMaxDbz: 49,
			currentDominant: "extreme" as const,
			nearestCell: null,
			threats: [
				{
					intensity: "extreme" as const,
					kind: "nucleo" as const,
					pixelCount: 300,
					maxDbz: 49.4,
					meanDbz: 41,
					centroidX: 100,
					centroidY: 100,
					lat: -25.12,
					lon: -50.70,
					distToTargetKm: 15.8,
					relevanceZone: "alert" as const,
					isolado: false,
					framesVivo: 4,
					tendencia: "enfraquecendo" as const,
					movement: {
						directionDeg: 90,
						speedKmh: 38,
						intervalMin: 10,
						dxPx: 4,
						dyPx: 0,
						fromLat: -25.12,
						fromLon: -50.8,
						toLat: -25.12,
						toLon: -50.7,
						deltaDbz: -4,
						sinalDissipacaoOutflow: true,
						tendencia: "enfraquecendo" as const,
					},
					threat: {
						bearingFromTargetDeg: 228,
						radialKmh: -34,
						radialFraction: -0.89,
						approach: "approaching" as const,
						etaMin: 28,
					},
				},
			],
		},
		instabilidade: {
			cape: 1120,
			cin: 45,
			shear06Kmh: 22,
			validoPara: "2026-12-31T16:00",
			fuso: "America/Sao_Paulo",
			fonte: "Open-Meteo",
			consultadoEm: frameTs,
		},
		barlavento: {
			ok: true,
			atualizadoEm: frameTs,
			fonte: "Open-Meteo GFS",
			alertaFrenteRajada: true,
			estacoes: [],
			maxRajadaKmh: 48,
			maiorQuedaTemp1hC: -4.1,
			maiorSaltoPressao1hHpa: 1.5,
			resumo: "Rajada a oeste",
		},
		diagnosticoTempestade: {
			sustentacao: "baixa" as const,
			sustentacaoScore: 32,
			riscoFrenteRajada: "alto" as const,
			rajadaScore: 76,
			cenario: "frente_de_rajada" as const,
			resumoCurto: "Risco de ventania",
			fatoresSustentacao: [],
			fatoresRajada: [],
			fatorSerraEsperanca: true,
			atualizadoEm: frameTs,
		},
	});

	test("cruza horário recente e coordenadas da localidade com o quadro de radar", () => {
		const agoraMs = baseTs + 7 * 60_000;
		const res = cruzarRelatoComRadar(mkState(baseTs), agoraMs, {
			lat: -25.125,
			lon: -50.695,
		});
		expect(res.radarFrameTs).toBe(baseTs);
		expect(res.radarDefasagemMin).toBe(7);
		expect(res.radarDbzLocal).toBe(49.4);
		expect(res.radarDistNucleoKm).toBeLessThan(2);
		expect(res.radarTendencia).toBe("enfraquecendo");
		expect(res.radarOutflow).toBe(true);
		expect(res.radarCenario).toBe("frente_de_rajada");
		expect(res.capeJkg).toBe(1120);
		expect(res.shear06Kmh).toBe(22);
		expect(res.barlaventoAlerta).toBe(true);
	});

	test("radar defasado (>45 min) não afirma 0 dBZ local", () => {
		const agoraMs = baseTs + 55 * 60_000;
		const res = cruzarRelatoComRadar(mkState(baseTs), agoraMs, {
			lat: -25.0244,
			lon: -50.5847,
		});
		expect(res.radarFrameTs).toBe(baseTs);
		expect(res.radarDefasagemMin).toBe(55);
		expect(res.radarDbzLocal).toBeNull();
		expect(res.radarDistNucleoKm).toBeNull();
	});

	test("coordenada fora dos limites de Ipiranga recai para a sede sem erro", () => {
		const agoraMs = baseTs + 5 * 60_000;
		const res = cruzarRelatoComRadar(mkState(baseTs), agoraMs, {
			lat: 0,
			lon: 0,
		});
		expect(res.radarDefasagemMin).toBe(5);
		// Sede (-25.0244, -50.5847) fica a ~15,7 km do núcleo (-25.12, -50.70)
		expect(res.radarDistNucleoKm).toBeGreaterThan(14);
		expect(res.radarDistNucleoKm).toBeLessThan(18);
		expect(res.radarDbzLocal).toBe(49.4);
	});
});

