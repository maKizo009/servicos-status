import { calcularCisalhamentoVetorKmh } from "./convective-indices.js";
import { getLatestRadarCache, saveRadarCache } from "./db.js";
import { logger } from "./logger.js";
import type {
	HourlyForecastPoint,
	RainViewerFrame,
	WeatherRadarData,
	WeatherState,
} from "./types.js";

const RAINVIEWER_API_URL =
	"https://api.rainviewer.com/public/weather-maps.json";
// Modelo Europeu ECMWF IFS ("O Rei" da meteorologia)
const OPEN_METEO_BASE_URL =
	"https://api.open-meteo.com/v1/forecast?latitude=-25.0244&longitude=-50.5847&current=temperature_2m,relative_humidity_2m,precipitation,wind_speed_10m,weather_code&hourly=temperature_2m,relativehumidity_2m,precipitation_probability,precipitation,cloudcover&models=ecmwf_ifs025&timezone=America%2FSao_Paulo";

const OPEN_METEO_API_URL = OPEN_METEO_BASE_URL.replace(
	"cloudcover&models=",
	"cloudcover,cape,convective_inhibition&models=",
);

// Complemento convectivo via GFS Seamless (fornece CIN, Lifted Index, UR 700/500 hPa
// e vento em altitude para cisalhamento 0–6 km, indisponíveis no ECMWF IFS 0.25°).
const OPEN_METEO_GFS_CONVECTIVE_URL =
	"https://api.open-meteo.com/v1/forecast?latitude=-25.0244&longitude=-50.5847&current=temperature_2m,dew_point_2m,wind_gusts_10m,wind_speed_10m,wind_direction_10m,surface_pressure&hourly=cape,convective_inhibition,lifted_index,relative_humidity_700hPa,relative_humidity_500hPa,wind_speed_500hPa,wind_direction_500hPa,wind_speed_925hPa,wind_direction_925hPa,wind_gusts_10m,dew_point_2m&models=gfs_seamless&forecast_days=1&timezone=America%2FSao_Paulo";

interface OpenMeteoGfsConvective {
	current?: {
		time?: string;
		temperature_2m?: number;
		dew_point_2m?: number;
		wind_gusts_10m?: number;
		wind_speed_10m?: number;
		wind_direction_10m?: number;
		surface_pressure?: number;
	};
	hourly?: {
		time?: string[];
		cape?: (number | null)[];
		convective_inhibition?: (number | null)[];
		lifted_index?: (number | null)[];
		relative_humidity_700hPa?: (number | null)[];
		relative_humidity_500hPa?: (number | null)[];
		wind_speed_500hPa?: (number | null)[];
		wind_direction_500hPa?: (number | null)[];
		wind_speed_925hPa?: (number | null)[];
		wind_direction_925hPa?: (number | null)[];
		wind_gusts_10m?: (number | null)[];
		dew_point_2m?: (number | null)[];
	};
}

let cachedWeatherState: WeatherState | null = null;

export async function fetchRainViewerRadar(): Promise<WeatherRadarData> {
	try {
		logger.info("Fetching RainViewer radar data...");
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 10_000);

		const res = await fetch(RAINVIEWER_API_URL, {
			signal: controller.signal,
			headers: {
				"User-Agent":
					"ServicosIpirangaStatus/1.0 (+https://ipiranga.pr.gov.br)",
			},
		});
		clearTimeout(timeoutId);

		if (!res.ok) {
			throw new Error(`RainViewer HTTP Error ${res.status}: ${res.statusText}`);
		}

		const data = (await res.json()) as {
			host?: string;
			version?: string;
			generated?: number;
			radar?: { past?: RainViewerFrame[]; nowcast?: RainViewerFrame[] };
			satellite?: { infrared?: RainViewerFrame[] };
		};

		let hasRegionalRain = false;
		const hostUrl = data.host || "https://tilecache.rainviewer.com";
		const past = data.radar?.past || [];
		if (past.length > 0) {
			const lastPath = past[past.length - 1].path;
			// Scan regional tiles for Campos Gerais (z=6 x=23 y=37, z=7 x=46 y=73)
			try {
				const checkTiles = [
					`${hostUrl}${lastPath}/256/7/46/73/2/1_1.png`,
					`${hostUrl}${lastPath}/256/7/45/73/2/1_1.png`,
					`${hostUrl}${lastPath}/256/7/46/74/2/1_1.png`,
					`${hostUrl}${lastPath}/256/7/46/72/2/1_1.png`,
					`${hostUrl}${lastPath}/256/7/47/73/2/1_1.png`,
					`${hostUrl}${lastPath}/256/6/23/37/2/1_1.png`,
				];
				for (const tileUrl of checkTiles) {
					const tRes = await fetch(tileUrl);
					if (tRes.ok) {
						const buf = await tRes.arrayBuffer();
						if (buf.byteLength > 1000) {
							hasRegionalRain = true;
							break;
						}
					}
				}
			} catch {
				// Ignore scan errors
			}
		}

		const radarData: WeatherRadarData = {
			host: hostUrl,
			version: data.version || "v2",
			generated: data.generated || Math.floor(Date.now() / 1000),
			radar: {
				past: data.radar?.past || [],
				nowcast: data.radar?.nowcast || [],
			},
			satellite: {
				infrared: data.satellite?.infrared || [],
			},
			status: "ok",
			lastSuccessTime: Date.now(),
			hasRegionalRain,
		};

		await saveRadarCache(radarData);
		logger.info("RainViewer radar data synced successfully", {
			pastFrames: radarData.radar.past.length,
			hasRegionalRain,
		});

		return radarData;
	} catch (err: unknown) {
		const errMsg = err instanceof Error ? err.message : String(err);
		logger.warn("RainViewer sync failed, applying resilience fallback", {
			error: errMsg,
		});

		const fallback = await getLatestRadarCache();
		if (fallback) {
			fallback.status = "degraded";
			fallback.error = `Fallback ativado (${errMsg})`;
			return fallback;
		}

		return {
			host: "https://tilecache.rainviewer.com",
			version: "v2",
			generated: Math.floor(Date.now() / 1000),
			radar: { past: [], nowcast: [] },
			satellite: { infrared: [] },
			status: "down",
			lastSuccessTime: 0,
			error: `Serviço indisponível: ${errMsg}`,
		};
	}
}

function buildOpenMeteoUrls(lat: number, lon: number) {
	const base = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,precipitation,wind_speed_10m,weather_code&hourly=temperature_2m,relativehumidity_2m,precipitation_probability,precipitation,cloudcover&models=ecmwf_ifs025&timezone=America%2FSao_Paulo`;
	const api = base.replace(
		"cloudcover&models=",
		"cloudcover,cape,convective_inhibition&models=",
	);
	const gfs = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,dew_point_2m,wind_gusts_10m,wind_speed_10m,wind_direction_10m,surface_pressure&hourly=cape,convective_inhibition,lifted_index,relative_humidity_700hPa,relative_humidity_500hPa,wind_speed_500hPa,wind_direction_500hPa,wind_speed_925hPa,wind_direction_925hPa,wind_gusts_10m,dew_point_2m&models=gfs_seamless&forecast_days=1&timezone=America%2FSao_Paulo`;
	return { base, api, gfs };
}

async function fetchGfsConvectiveSupplement(
	gfsUrl = OPEN_METEO_GFS_CONVECTIVE_URL,
): Promise<OpenMeteoGfsConvective | null> {
	try {
		const res = await fetch(gfsUrl, {
			signal: AbortSignal.timeout(5_000),
		});
		if (!res.ok) return null;
		return (await res.json()) as OpenMeteoGfsConvective;
	} catch {
		return null;
	}
}

export async function fetchCurrentWeather(
	lat = -25.0244,
	lon = -50.5847,
): Promise<{
	tempC: number;
	condition: string;
	rainProbabilityPct: number;
	windKmh: number;
	humidityPct: number;
	hourlyForecast: HourlyForecastPoint[];
	instabilidade: WeatherState["instabilidade"];
	/** O fetch REAL funcionou? false = valores abaixo são defaults inventados. */
	ok: boolean;
	erro: string | null;
}> {
	try {
		const urls = buildOpenMeteoUrls(lat, lon);
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 6_000);

		const gfsPromise = fetchGfsConvectiveSupplement(urls.gfs);
		let res = await fetch(urls.api, { signal: controller.signal });
		clearTimeout(timeoutId);
		// Preserve o clima existente caso as novas variáveis não sejam aceitas.
		if (!res.ok)
			res = await fetch(urls.base, {
				signal: AbortSignal.timeout(6000),
			});

		if (!res.ok) {
			throw new Error(`OpenMeteo HTTP ${res.status}`);
		}

		const [data, gfs] = await Promise.all([
			res.json() as Promise<{
				current?: {
					time?: string;
					temperature_2m?: number;
					wind_speed_10m?: number;
					weather_code?: number;
					relative_humidity_2m?: number;
					precipitation?: number;
				};
				hourly?: {
					time?: string[];
					cape?: (number | null)[];
					convective_inhibition?: (number | null)[];
					temperature_2m?: number[];
					precipitation_probability?: number[];
					precipitation?: number[];
					relativehumidity_2m?: number[];
				};
			}>,
			gfsPromise,
		]);

		const tempRaw = data.current?.temperature_2m ?? 21;
		const tempC = Math.round(tempRaw);
		const windKmh = Math.round(data.current?.wind_speed_10m ?? 12);
		const code = data.current?.weather_code ?? 0;
		const humidityPct = data.current?.relative_humidity_2m ?? 70;

		const hourlyForecast: HourlyForecastPoint[] = [];
		const times = data.hourly?.time || [];
		const temps = data.hourly?.temperature_2m || [];
		// O horário da resposta já está no fuso solicitado; compare data e hora completas.
		const horaAtual = data.current?.time?.slice(0, 13);
		const indiceInstabilidade = horaAtual
			? times.findIndex((t) => t.slice(0, 13) === horaAtual)
			: -1;
		const valorValido = (v: number | null | undefined): number | null =>
			typeof v === "number" && Number.isFinite(v) ? v : null;

		// Alinha o índice horário do complemento GFS com a hora atual
		const gfsTimes = gfs?.hourly?.time ?? [];
		const gfsHora = gfs?.current?.time?.slice(0, 13) ?? horaAtual;
		const gfsIdx = gfsHora
			? gfsTimes.findIndex((t) => t.slice(0, 13) === gfsHora)
			: -1;

		const ecmwfCape =
			indiceInstabilidade >= 0
				? valorValido(data.hourly?.cape?.[indiceInstabilidade])
				: null;
		const ecmwfCin =
			indiceInstabilidade >= 0
				? valorValido(data.hourly?.convective_inhibition?.[indiceInstabilidade])
				: null;
		const gfsCape =
			gfsIdx >= 0 ? valorValido(gfs?.hourly?.cape?.[gfsIdx]) : null;
		const gfsCin =
			gfsIdx >= 0
				? valorValido(gfs?.hourly?.convective_inhibition?.[gfsIdx])
				: null;
		const liftedIndex =
			gfsIdx >= 0 ? valorValido(gfs?.hourly?.lifted_index?.[gfsIdx]) : null;
		const rh700Pct =
			gfsIdx >= 0
				? valorValido(gfs?.hourly?.relative_humidity_700hPa?.[gfsIdx])
				: null;
		const rh500Pct =
			gfsIdx >= 0
				? valorValido(gfs?.hourly?.relative_humidity_500hPa?.[gfsIdx])
				: null;
		const dewPointC =
			valorValido(gfs?.current?.dew_point_2m) ??
			(gfsIdx >= 0 ? valorValido(gfs?.hourly?.dew_point_2m?.[gfsIdx]) : null);
		const spreadTTdC =
			dewPointC != null
				? Math.round((tempRaw - dewPointC) * 10) / 10
				: null;
		const shear06Kmh =
			gfsIdx >= 0
				? calcularCisalhamentoVetorKmh(
						valorValido(gfs?.hourly?.wind_speed_500hPa?.[gfsIdx]),
						valorValido(gfs?.hourly?.wind_direction_500hPa?.[gfsIdx]),
						valorValido(gfs?.hourly?.wind_speed_925hPa?.[gfsIdx]) ??
							valorValido(gfs?.current?.wind_speed_10m),
						valorValido(gfs?.hourly?.wind_direction_925hPa?.[gfsIdx]) ??
							valorValido(gfs?.current?.wind_direction_10m),
					)
				: null;
		const windGusts10mKmh =
			valorValido(gfs?.hourly?.wind_gusts_10m?.[gfsIdx]) ??
			valorValido(gfs?.current?.wind_gusts_10m);
		const surfacePressureHpa = valorValido(gfs?.current?.surface_pressure);
		const usouGfs =
			gfs != null &&
			(gfsCin != null ||
				shear06Kmh != null ||
				rh500Pct != null ||
				rh700Pct != null ||
				dewPointC != null);

		const instabilidade =
			indiceInstabilidade < 0 && gfsIdx < 0
				? null
				: {
						cape: ecmwfCape ?? gfsCape,
						cin: ecmwfCin ?? gfsCin,
						liftedIndex,
						dewPointC,
						spreadTTdC,
						rh700Pct,
						rh500Pct,
						shear06Kmh,
						windGusts10mKmh,
						surfacePressureHpa,
						validoPara:
							(indiceInstabilidade >= 0 ? times[indiceInstabilidade] : null) ??
							gfsTimes[gfsIdx] ??
							new Date().toISOString(),
						fuso: "America/Sao_Paulo",
						fonte: usouGfs
							? "Open-Meteo / ECMWF IFS + GFS"
							: "Open-Meteo / ECMWF IFS 0.25°",
						consultadoEm: Date.now(),
					};
		const probs = data.hourly?.precipitation_probability || [];
		const precips = data.hourly?.precipitation || [];

		// Usa o horário local de Brasília devolvido pelo Open-Meteo (nunca new Date().getHours(),
		// que na Vercel roda em UTC e deslocava a previsão horária em +3 h).
		const horaRef =
			horaAtual ??
			new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 13);
		let probIndex = times.findIndex((t) => t.slice(0, 13) >= horaRef);
		if (probIndex < 0) probIndex = 0;
		const rainProbabilityPct = probs[probIndex] ?? 15;

		for (let i = probIndex; i < times.length && hourlyForecast.length < 6; i++) {
			const hhmm = times[i]?.slice(11, 16) || "00:00";
			hourlyForecast.push({
				time: hhmm,
				tempC: Math.round(temps[i] ?? tempC),
				rainProbabilityPct: Math.round(probs[i] ?? rainProbabilityPct),
				precipitationMm: Number((precips[i] ?? 0).toFixed(1)),
			});
		}

		const conditionMap: Record<number, string> = {
			0: "Céu Limpo",
			1: "Predominantemente Ensolarado",
			2: "Parcialmente Nublado",
			3: "Encoberto",
			45: "Nevoeiro",
			48: "Geada / Nevoeiro",
			51: "Garoa Leve",
			53: "Garoa Moderada",
			55: "Garoa Densa",
			61: "Chuva Leve",
			63: "Chuva Moderada",
			65: "Chuva Forte",
			80: "Pancadas de Chuva Leves",
			81: "Pancadas de Chuva Moderadas",
			82: "Pancadas de Chuva Violentas",
			95: "Temporal com Trovoadas",
			96: "Temporal com Granizo",
		};

		return {
			tempC,
			condition: conditionMap[code] || "Nublado",
			rainProbabilityPct,
			windKmh,
			humidityPct,
			hourlyForecast,
			instabilidade,
			ok: true,
			erro: null,
		};
	} catch (err: unknown) {
		logger.warn("Weather forecast fetch failed, using defaults", {
			error: String(err),
		});
		return {
			tempC: 22,
			condition: "Parcialmente Nublado",
			rainProbabilityPct: 20,
			windKmh: 14,
			humidityPct: 68,
			hourlyForecast: [],
			instabilidade: null,
			// Defaults INVENTADOS — o source-health marca a fonte como fora
			// para o vigia alertar em vez do site mentir em silêncio.
			ok: false,
			erro: String(err),
		};
	}
}

const cachedWeatherBySlug = new Map<string, WeatherState>();

export function setCachedWeatherState(state: WeatherState): void {
	cachedWeatherState = state;
	cachedWeatherBySlug.set("ipiranga", state);
}

export function getCachedWeatherState(): WeatherState | null {
	return cachedWeatherState;
}

export function setCachedWeatherStateForMunicipio(
	slug: string,
	state: WeatherState,
): void {
	cachedWeatherBySlug.set(slug, state);
	if (slug === "ipiranga") cachedWeatherState = state;
}

export function getCachedWeatherStateForMunicipio(
	slug: string,
): WeatherState | null {
	return cachedWeatherBySlug.get(slug) ?? (slug === "ipiranga" ? cachedWeatherState : null);
}
