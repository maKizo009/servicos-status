import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cruzarRelatoComRadar } from "../src/convective-indices.js";
import { getBboxMunicipio, getGeoJsonRegiao, getMunicipio } from "../src/geo-municipio.js";
import {
	MUNICIPIOS_SEED,
	normalizarSlugMunicipio,
	resumirMunicipioPublico,
} from "../src/municipios.js";

const pgLocalidades = JSON.parse(
	readFileSync(
		new URL("../src/public/localidades-ponta-grossa.json", import.meta.url),
		"utf8",
	),
) as {
	municipio: string;
	uf: string;
	ibge: string;
	localidades: Array<{
		nome: string;
		lat: number;
		lon: number;
		tier: number;
		tipo: string;
	}>;
};

describe("catálogo oficial de bairros e localidades de Ponta Grossa/PR", () => {
	test("todas as coordenadas caem dentro do polígono IBGE 4119905 e têm nomes únicos", () => {
		expect(pgLocalidades.municipio).toBe("Ponta Grossa");
		expect(pgLocalidades.uf).toBe("PR");
		expect(pgLocalidades.ibge).toBe("4119905");
		expect(pgLocalidades.localidades.length).toBeGreaterThanOrEqual(30);

		const nomes = new Set<string>();
		for (const loc of pgLocalidades.localidades) {
			expect(loc.nome.trim().length).toBeGreaterThan(0);
			expect(nomes.has(loc.nome)).toBe(false);
			nomes.add(loc.nome);
			expect([1, 2]).toContain(loc.tier);
			const mun = getMunicipio(loc.lat, loc.lon);
			expect(mun?.codigo).toBe("4119905");
		}

		for (const obrigatorio of [
			"Centro",
			"Uvaranas",
			"Nova Rússia",
			"Oficinas",
			"Cará-Cará",
			"Chapada",
			"Guaragi",
			"Itaiacoca",
			"Piriquitos",
			"Uvaia",
		]) {
			expect(nomes.has(obrigatorio)).toBe(true);
		}
	});
});

describe("geometria dinâmica IBGE e cruzamento agnóstico por município", () => {
	test("getGeoJsonRegiao gera malha para Ponta Grossa e Ipiranga com isCenter primeiro", () => {
		const geoPg = getGeoJsonRegiao("4119905");
		expect(geoPg).not.toBeNull();
		expect(geoPg!.features.length).toBeGreaterThan(5);
		expect(geoPg!.features[0].properties.code).toBe("4119905");
		expect(geoPg!.features[0].properties.isCenter).toBe(true);

		const geoIp = getGeoJsonRegiao("4110508");
		expect(geoIp).not.toBeNull();
		expect(geoIp!.features[0].properties.code).toBe("4110508");
		expect(geoIp!.features[0].properties.isCenter).toBe(true);

		expect(getGeoJsonRegiao("9999999")).toBeNull();
	});

	test("cruzarRelatoComRadar valida coordenadas pela bbox do município escolhido (Ponta Grossa)", () => {
		const pg = MUNICIPIOS_SEED.find((m) => m.slug === "ponta-grossa")!;
		const baseTs = Date.UTC(2026, 11, 31, 20, 0, 0);
		const state = {
			radar: { radar: { past: [{ time: Math.floor(baseTs / 1000) }] } },
			nowcast: {
				analyzedAt: baseTs + 60_000,
				frames: [
					{
						time: baseTs,
						maxDbz: 47,
						coverage: 0.1,
						cells: [
							{
								intensity: "heavy" as const,
								pixelCount: 200,
								maxDbz: 47,
								meanDbz: 39,
								centroidX: 120,
								centroidY: 120,
								lat: -25.095,
								lon: -50.118, // sobre Uvaranas (PG)
							},
						],
					},
				],
				movement: null,
				currentMaxDbz: 47,
				currentDominant: "heavy" as const,
				nearestCell: null,
				threats: [],
			},
		};

		// Uvaranas em Ponta Grossa: dentro da bbox de PG e sobre a célula
		const hit = cruzarRelatoComRadar(
			state,
			baseTs + 5 * 60_000,
			{ lat: -25.09465, lon: -50.11788 },
			{ lat: pg.lat, lon: pg.lon, bbox: pg.bbox },
		);
		expect(hit.radarDbzLocal).toBe(47);
		expect(hit.radarDefasagemMin).toBe(5);
		expect(normalizarSlugMunicipio("Ponta Grossa!")).toBe("ponta-grossa");
		expect(resumirMunicipioPublico(pg).geoUrl).toBe("/api/geo/ponta-grossa");
	});
});

describe("persistência agnóstica de municípios e push multi-cidade no SQLite", () => {
	const tmpDir = mkdtempSync(join(tmpdir(), "monitor-mun-test-"));
	const prevUrl = process.env.TURSO_DATABASE_URL;
	const prevToken = process.env.TURSO_AUTH_TOKEN;

	afterAll(async () => {
		const { closeDb } = await import("../src/db.js");
		closeDb();
		if (prevUrl === undefined) delete process.env.TURSO_DATABASE_URL;
		else process.env.TURSO_DATABASE_URL = prevUrl;
		if (prevToken === undefined) delete process.env.TURSO_AUTH_TOKEN;
		else process.env.TURSO_AUTH_TOKEN = prevToken;
		rmSync(tmpDir, { recursive: true, force: true });
	});

	test("permite cadastrar novo município apenas via banco e assinar push em múltiplas cidades", async () => {
		process.env.TURSO_DATABASE_URL = `file:${join(tmpDir, "test.db")}`;
		delete process.env.TURSO_AUTH_TOKEN;
		const dbMod = await import("../src/db.js");
		const munMod = await import("../src/municipios.js");
		dbMod.closeDb();
		munMod.invalidarCacheMunicipios();

		await dbMod.initDb();

		const iniciais = await munMod.listarMunicipios({ ignorarCache: true });
		expect(iniciais.map((m) => m.slug)).toEqual(["ipiranga", "ponta-grossa"]);

		// Adiciona um 3º município (Imbituva) puramente via banco de dados
		const bboxImbituva = getBboxMunicipio("4110102")!;
		await munMod.salvarMunicipio({
			slug: "imbituva",
			nome: "Imbituva",
			uf: "PR",
			codigoIbge: "4110102",
			lat: -25.2297,
			lon: -50.6025,
			bbox: bboxImbituva,
			ativo: true,
			padrao: false,
			ordem: 3,
			copelNome: "IMBITUVA",
			copelTotalUcs: 13000,
			copelPushMinUcs: 150,
			saneparNome: "Imbituva",
			cemadenEstacoes: [],
			anaEstacoes: [],
			hidroModelo: "nenhum",
			localidadesUrl: null,
		});

		const atualizados = await munMod.listarMunicipios({ ignorarCache: true });
		expect(atualizados.map((m) => m.slug)).toEqual([
			"ipiranga",
			"ponta-grossa",
			"imbituva",
		]);

		// Simula inscrição push acompanhando Ipiranga + Ponta Grossa simultaneamente
		const db = await dbMod.getDbClient();
		const ep = "https://fcm.googleapis.com/fcm/send/teste-multi-cidade";
		await db.execute({
			sql: "INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
			args: [ep, "chaveP256dhTeste", "chaveAuthTeste", Date.now(), Date.now()],
		});
		const salvos = await dbMod.definirMunicipiosPush(ep, [
			"ponta-grossa",
			"ipiranga",
			"ponta-grossa",
		]);
		expect(salvos).toEqual(["ponta-grossa", "ipiranga"]);
		expect(await dbMod.listarMunicipiosPush(ep)).toEqual([
			"ipiranga",
			"ponta-grossa",
		]);

		const subPg = await dbMod.listarEndpointsPorMunicipio("ponta-grossa");
		const subIp = await dbMod.listarEndpointsPorMunicipio("ipiranga");
		const subImb = await dbMod.listarEndpointsPorMunicipio("imbituva");
		expect(subPg.map((s) => s.endpoint)).toEqual([ep]);
		expect(subIp.map((s) => s.endpoint)).toEqual([ep]);
		expect(subImb.length).toBe(0);

		// Valida prova de posse das chaves em salvarMunicipiosPush / obterMunicipiosPush
		const pushMod = await import("../src/push.js");
		const negado = await pushMod.salvarMunicipiosPush(
			{ endpoint: ep, keys: { p256dh: "errada", auth: "errada" } },
			["imbituva"],
		);
		expect(negado.ok).toBe(false);

		const aceito = await pushMod.salvarMunicipiosPush(
			{ endpoint: ep, keys: { p256dh: "chaveP256dhTeste", auth: "chaveAuthTeste" } },
			["ponta-grossa", "imbituva", "cidade-inexistente"],
		);
		expect(aceito.ok).toBe(true);
		expect(aceito.municipios).toEqual(["ponta-grossa", "imbituva"]);

		const lidos = await pushMod.obterMunicipiosPush({
			endpoint: ep,
			keys: { p256dh: "chaveP256dhTeste", auth: "chaveAuthTeste" },
		});
		expect(lidos.ok).toBe(true);
		expect(lidos.municipios).toEqual(["imbituva", "ponta-grossa"]);
	});

	test("projetarNowcastParaMunicipio reprojeta células já decodificadas para Ponta Grossa sem decodificar PNG", async () => {
		const { projetarNowcastParaMunicipio } = await import("../src/sync-municipios.js");
		const baseTs = Date.UTC(2026, 11, 31, 20, 0, 0);
		const baseNowcast = {
			analyzedAt: baseTs,
			frames: [
				{
					time: baseTs,
					maxDbz: 51,
					coverage: 0.12,
					cells: [
						{
							intensity: "extreme" as const,
							pixelCount: 400,
							maxDbz: 51,
							meanDbz: 43,
							centroidX: 250,
							centroidY: 250,
							lat: -25.10,
							lon: -50.25, // ~9 km a oeste de Ponta Grossa, ~35 km a leste de Ipiranga
							trackedMovement: {
								directionDeg: 90, // indo para Leste (em direção a PG, se afastando de Ipiranga!)
								speedKmh: 45,
								intervalMin: 10,
								dxPx: 8,
								dyPx: 0,
								fromLat: -25.10,
								fromLon: -50.35,
								toLat: -25.10,
								toLon: -50.25,
								deltaDbz: 2,
								tendencia: "estavel" as const,
							},
						},
					],
				},
			],
			movement: null,
			currentMaxDbz: 51,
			currentDominant: "extreme" as const,
			nearestCell: null,
			threats: [],
		};

		const projPg = projetarNowcastParaMunicipio(baseNowcast, {
			lat: -25.0945,
			lon: -50.1633,
		});
		const projIp = projetarNowcastParaMunicipio(baseNowcast, {
			lat: -25.0244,
			lon: -50.5847,
		});
		expect(projPg?.threats.length).toBe(1);
		expect(projPg?.threats[0].threat?.approach).toBe("approaching");
		expect(projPg?.threats[0].relevanceZone).toBe("alert");
		expect(projIp?.threats[0].threat?.approach).toBe("receding");
		expect(projIp?.threats[0].relevanceZone).toBe("monitor");
	});
});
