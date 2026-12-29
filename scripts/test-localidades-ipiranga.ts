import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

interface Localidade {
	nome: string;
	lat: number;
	lon: number;
	tier: number;
	tipo: string;
}

const raw = JSON.parse(
	readFileSync(
		new URL("../src/public/localidades-ipiranga.json", import.meta.url),
		"utf8",
	),
) as {
	municipio: string;
	uf: string;
	ibge: string;
	localidades: Localidade[];
};

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
	const toRad = Math.PI / 180;
	const dLat = (lat2 - lat1) * toRad;
	const dLon = (lon2 - lon1) * toRad;
	const a =
		Math.sin(dLat / 2) ** 2 +
		Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
	return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

describe("catálogo de localidades rurais de Ipiranga/PR", () => {
	test("possui metadados oficiais, nomes únicos e coordenadas dentro da área de Ipiranga", () => {
		expect(raw.municipio).toBe("Ipiranga");
		expect(raw.uf).toBe("PR");
		expect(raw.ibge).toBe("4110508");
		expect(raw.localidades.length).toBeGreaterThanOrEqual(50);

		const nomes = new Set<string>();
		for (const loc of raw.localidades) {
			expect(loc.nome.trim().length).toBeGreaterThan(0);
			expect(nomes.has(loc.nome)).toBe(false);
			nomes.add(loc.nome);
			expect(loc.lat).toBeGreaterThan(-25.25);
			expect(loc.lat).toBeLessThan(-24.78);
			expect(loc.lon).toBeGreaterThan(-50.88);
			expect(loc.lon).toBeLessThan(-50.34);
			expect([1, 2]).toContain(loc.tier);
		}
	});

	test("identifica corretamente a comunidade mais próxima para coordenadas reais da Copel/CEMADEN", () => {
		const nearest = (lat: number, lon: number) =>
			raw.localidades
				.map((l) => ({ nome: l.nome, distKm: haversineKm(lat, lon, l.lat, l.lon) }))
				.sort((a, b) => a.distKm - b.distKm)[0];

		expect(nearest(-25.0251, -50.5818)?.nome).toBe("Centro");
		expect(nearest(-24.92401, -50.59779)?.nome).toBe("São Brás");
		expect(nearest(-25.09492, -50.5812)?.nome).toBe("Queimadas");
		expect(nearest(-25.02049, -50.70188)?.nome).toBe("Faxinal do Santana");
	});
});
