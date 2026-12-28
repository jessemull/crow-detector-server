import { Injectable } from '@nestjs/common';
import { createLogger } from 'src/common/logger/logger.config';
import { loadAppConfig } from 'src/config/app.config';

export type WeatherRating = 'Good' | 'Fair' | 'Poor';

export interface WeatherSummary {
  rating: WeatherRating;
  summary: string;
}

const CACHE_MS = 15 * 60 * 1000;
const RETRY_MS = 60 * 1000;
/** Older than this, a forecast is no longer worth showing. */
const STALE_LIMIT_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 5_000;
const SERVICE_ORIGIN = 'https://api.weather.gov/';

interface HourlyPeriod {
  temperature?: number | null;
  temperatureUnit?: string;
  shortForecast?: string;
  probabilityOfPrecipitation?: { value?: number | null };
}

/** Messages of this class are written here and never carry the location. */
class WeatherError extends Error {}

export function rateRainChance(chance: number): WeatherRating {
  if (chance >= 60) {
    return 'Poor';
  }
  return chance >= 30 ? 'Fair' : 'Good';
}

/**
 * Current conditions from the US National Weather Service. Only the server
 * calls it, and only the summary leaves here, so the location stays private.
 */
@Injectable()
export class WeatherService {
  private readonly logger = createLogger(WeatherService.name);
  private readonly location = loadAppConfig().weather;
  private cached: {
    value: WeatherSummary | null;
    fetchedAt: number;
    until: number;
  } | null = null;
  private inFlight: Promise<WeatherSummary | null> | null = null;

  async current(now = Date.now()): Promise<WeatherSummary | null> {
    const { latitude, longitude } = this.location;
    if (latitude === undefined || longitude === undefined) {
      return null;
    }
    if (this.cached && this.cached.until > now) {
      return this.cached.value;
    }

    this.inFlight ??= this.refresh(latitude, longitude, now).finally(() => {
      this.inFlight = null;
    });

    // A recent answer is served at once while the new one is fetched.
    if (this.cached?.value && now - this.cached.fetchedAt < STALE_LIMIT_MS) {
      return this.cached.value;
    }
    return this.inFlight;
  }

  private async refresh(
    latitude: number,
    longitude: number,
    now: number,
  ): Promise<WeatherSummary | null> {
    try {
      const value = await this.fetchSummary(latitude, longitude);
      this.cached = { value, fetchedAt: now, until: now + CACHE_MS };
    } catch (error) {
      // Other errors can quote the request URL, which holds the coordinates.

      const reason =
        error instanceof WeatherError
          ? error.message
          : error instanceof Error
            ? error.name
            : 'unknown';
      this.logger.warn(`Weather lookup failed: ${reason}`);

      const fetchedAt = this.cached?.fetchedAt ?? 0;
      const usable = now - fetchedAt < STALE_LIMIT_MS;
      this.cached = {
        value: usable ? (this.cached?.value ?? null) : null,
        fetchedAt,
        until: now + RETRY_MS,
      };
    }
    return this.cached.value;
  }

  private async fetchSummary(
    latitude: number,
    longitude: number,
  ): Promise<WeatherSummary> {
    const point = (await this.getJson(
      `${SERVICE_ORIGIN}points/${latitude},${longitude}`,
    )) as { properties?: { forecastHourly?: string } };
    const url = point.properties?.forecastHourly;
    if (!url?.startsWith(SERVICE_ORIGIN)) {
      throw new WeatherError('No hourly forecast link');
    }

    const forecast = (await this.getJson(url)) as {
      properties?: { periods?: HourlyPeriod[] };
    };
    const period = forecast.properties?.periods?.[0];
    const chance = period?.probabilityOfPrecipitation?.value;
    if (
      !period?.shortForecast ||
      typeof period.temperature !== 'number' ||
      typeof chance !== 'number'
    ) {
      throw new WeatherError('Incomplete forecast');
    }

    return {
      rating: rateRainChance(chance),
      summary: `${period.shortForecast}, ${period.temperature}°${period.temperatureUnit ?? 'F'}. ${chance}% chance of rain.`,
    };
  }

  private async getJson(url: string): Promise<unknown> {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'camera-status/1.0' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new WeatherError(`Weather service answered ${response.status}`);
    }
    return response.json();
  }
}
