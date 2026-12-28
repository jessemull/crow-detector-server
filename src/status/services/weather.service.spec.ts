import { rateRainChance, WeatherService } from './weather.service';

describe('WeatherService', () => {
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };
  const fetchMock = jest.fn();

  const reply = (body: unknown, ok = true) => ({
    ok,
    status: ok ? 200 : 500,
    json: () => Promise.resolve(body),
  });
  const point = reply({
    properties: { forecastHourly: 'https://example.test/hourly' },
  });
  const hourly = (period: object) =>
    reply({ properties: { periods: [period] } });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.WEATHER_LAT = '10';
    process.env.WEATHER_LON = '20';
    global.fetch = fetchMock;
  });

  afterAll(() => {
    global.fetch = originalFetch;
    process.env = originalEnv;
  });

  it('rates the chance of rain', () => {
    expect(rateRainChance(29)).toBe('Good');
    expect(rateRainChance(30)).toBe('Fair');
    expect(rateRainChance(60)).toBe('Poor');
  });

  it('summarizes the current hour and caches it', async () => {
    fetchMock.mockResolvedValueOnce(point).mockResolvedValueOnce(
      hourly({
        temperature: 49,
        temperatureUnit: 'F',
        shortForecast: 'Partly Cloudy',
        probabilityOfPrecipitation: { value: 20 },
      }),
    );
    const service = new WeatherService();
    const expected = {
      rating: 'Good',
      summary: 'Partly Cloudy, 49°F. 20% chance of rain.',
    };

    await expect(service.current(0)).resolves.toEqual(expected);
    await expect(service.current(1_000)).resolves.toEqual(expected);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks nothing when no location is set', async () => {
    delete process.env.WEATHER_LAT;

    await expect(new WeatherService().current()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['the service fails', [reply({}, false)]],
    ['there is no hourly link', [reply({})]],
    ['the forecast is empty', [point, hourly({})]],
  ])('returns nothing when %s', async (_name, replies) => {
    for (const next of replies) {
      fetchMock.mockResolvedValueOnce(next);
    }

    await expect(new WeatherService().current()).resolves.toBeNull();
  });
});
