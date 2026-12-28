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
const TIMEOUT_MS = 5_000;

interface HourlyPeriod {
  temperature?: number;
  temperatureUnit?: string;
  shortForecast?: string;
  probabilityOfPrecipitation?: { value?: number | null };
}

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
  private cached: { value: WeatherSummary | null; until: number } | null = null;

  async current(now = Date.now()): Promise<WeatherSummary | null> {
    const { latitude, longitude } = this.location;
    if (latitude === undefined || longitude === undefined) {
      return null;
    }
    if (this.cached && this.cached.until > now) {
      return this.cached.value;
    }

    try {
      const value = await this.fetchSummary(latitude, longitude);
      this.cached = { value, until: now + CACHE_MS };
    } catch (error) {
      // The request URL holds the coordinates, so only the error type is logged.
      this.logger.warn(
        `Weather lookup failed: ${error instanceof Error ? error.name : 'unknown'}`,
      );
      this.cached = { value: null, until: now + RETRY_MS };
    }
    return this.cached.value;
  }

  private async fetchSummary(
    latitude: number,
    longitude: number,
  ): Promise<WeatherSummary> {
    const point = (await this.getJson(
      `https://api.weather.gov/points/${latitude},${longitude}`,
    )) as { properties?: { forecastHourly?: string } };
    const url = point.properties?.forecastHourly;
    if (!url) {
      throw new Error('No hourly forecast');
    }

    const forecast = (await this.getJson(url)) as {
      properties?: { periods?: HourlyPeriod[] };
    };
    const period = forecast.properties?.periods?.[0];
    if (!period?.shortForecast || period.temperature === undefined) {
      throw new Error('Empty forecast');
    }

    const chance = period.probabilityOfPrecipitation?.value ?? 0;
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
      throw new Error(`Weather service answered ${response.status}`);
    }
    return response.json();
  }
}
