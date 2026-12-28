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
    properties: { forecastHourly: 'https://api.weather.gov/hourly' },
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

  const good = () =>
    hourly({
      temperature: 49,
      shortForecast: 'Sunny',
      probabilityOfPrecipitation: { value: 0 },
    });

  it('shares one lookup between requests that arrive together', async () => {
    fetchMock.mockResolvedValueOnce(point).mockResolvedValueOnce(good());
    const service = new WeatherService();

    await Promise.all([service.current(0), service.current(0)]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]).toEqual([
      'https://api.weather.gov/points/10,20',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ]);
  });

  it('keeps a recent forecast through a failed refresh, but not an old one', async () => {
    fetchMock.mockResolvedValueOnce(point).mockResolvedValueOnce(good());
    const service = new WeatherService();
    const first = await service.current(0);
    fetchMock.mockResolvedValue(reply({}, false));
    const minute = 60_000;

    await expect(service.current(16 * minute)).resolves.toEqual(first);
    await new Promise(process.nextTick);
    await expect(service.current(16 * minute + 1)).resolves.toEqual(first);
    await expect(service.current(90 * minute)).resolves.toBeNull();
  });

  it.each([
    ['the service fails', [reply({}, false)]],
    ['there is no hourly link', [reply({})]],
    ['the forecast is empty', [point, hourly({})]],
    [
      'the temperature is missing',
      [point, hourly({ shortForecast: 'Sunny', temperature: null })],
    ],
    [
      'the rain chance is missing',
      [point, hourly({ shortForecast: 'Sunny', temperature: 49 })],
    ],
    [
      'the forecast link leaves the weather service',
      [reply({ properties: { forecastHourly: 'https://example.test/x' } })],
    ],
  ])('returns nothing when %s', async (_name, replies) => {
    for (const next of replies) {
      fetchMock.mockResolvedValueOnce(next);
    }

    await expect(new WeatherService().current()).resolves.toBeNull();
  });
});
