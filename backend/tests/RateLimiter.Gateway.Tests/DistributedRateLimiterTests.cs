using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc.Testing;
using Testcontainers.Redis;

namespace RateLimiter.Gateway.Tests;

/// <summary>
/// Three gateway instances share one real Redis (started in Docker by
/// Testcontainers). Fires a concurrent burst across all three and checks that
/// the combined number of accepted requests never exceeds the limit.
/// </summary>
public sealed class DistributedRateLimiterTests : IAsyncLifetime
{
    private const int Instances = 3;
    private const int Limit = 10;
    private const int Requests = 100;

    private readonly RedisContainer _redis = new RedisBuilder("redis:7.4").Build();
    private readonly List<WebApplicationFactory<Program>> _gateways = [];

    public async Task InitializeAsync()
    {
        await _redis.StartAsync();
        for (var i = 0; i < Instances; i++)
        {
            _gateways.Add(new WebApplicationFactory<Program>().WithWebHostBuilder(host =>
                host.UseSetting("Redis:ConnectionString", _redis.GetConnectionString())));
        }
    }

    public async Task DisposeAsync()
    {
        foreach (var gateway in _gateways) await gateway.DisposeAsync();
        await _redis.DisposeAsync();
    }

    /// <summary>
    /// Each config allows exactly <see cref="Limit"/> requests during the test:
    /// refill / leak rates are near zero and windows are long, so nothing frees
    /// up mid-burst. (The fixed window is aligned to UTC days; a run that
    /// straddles midnight could see a reset.)
    /// </summary>
    private static object ConfigFor(string algorithm) => algorithm switch
    {
        "token-bucket" => new { algorithm, capacity = Limit, refillRate = 0.001 },
        "leaky-bucket" => new { algorithm, capacity = Limit, leakRate = 0.001 },
        "fixed-window" => new { algorithm, windowSec = 86_400, maxRequests = Limit },
        "sliding-window-log" => new { algorithm, windowSec = 3_600, maxRequests = Limit },
        _ => throw new ArgumentOutOfRangeException(nameof(algorithm)),
    };

    [Theory]
    [InlineData("token-bucket")]
    [InlineData("leaky-bucket")]
    [InlineData("fixed-window")]
    [InlineData("sliding-window-log")]
    public async Task Limit_holds_across_gateway_instances_under_concurrent_load(string algorithm)
    {
        var clients = _gateways.Select(g => g.CreateClient()).ToArray();
        (await clients[0].PutAsJsonAsync("/api/rate-limit/config", ConfigFor(algorithm))).EnsureSuccessStatusCode();

        // Hold every request at a gate, then release them all at once.
        var gate = new TaskCompletionSource();
        var calls = Enumerable.Range(0, Requests).Select(async i =>
        {
            await gate.Task;
            var response = await clients[i % Instances].PostAsJsonAsync("/api/rate-limit/evaluate",
                new { requestId = $"req-{i}", clientId = "load-test" });
            return (response.StatusCode,
                    Instance: response.Headers.GetValues("X-Instance").Single(),
                    RetryAfter: response.Headers.RetryAfter);
        }).ToArray();
        gate.SetResult();
        var results = await Task.WhenAll(calls);

        Assert.Equal(Limit, results.Count(r => r.StatusCode == HttpStatusCode.OK));
        Assert.Equal(Requests - Limit, results.Count(r => r.StatusCode == HttpStatusCode.TooManyRequests));
        Assert.Equal(Instances, results.Select(r => r.Instance).Distinct().Count());
        Assert.All(results.Where(r => r.StatusCode == HttpStatusCode.TooManyRequests),
            r => Assert.NotNull(r.RetryAfter));
    }

    [Fact]
    public async Task Leaky_bucket_gives_queued_requests_slots_one_interval_apart()
    {
        var client = _gateways[0].CreateClient();
        // 10 per second = one departure slot every 100 ms.
        (await client.PutAsJsonAsync("/api/rate-limit/config",
            new { algorithm = "leaky-bucket", capacity = 5, leakRate = 10 })).EnsureSuccessStatusCode();

        var delays = new List<long>();
        for (var i = 0; i < 5; i++)
        {
            var response = await client.PostAsJsonAsync("/api/rate-limit/evaluate",
                new { requestId = $"q{i}", clientId = "queue-test" });
            response.EnsureSuccessStatusCode();
            var body = await response.Content.ReadFromJsonAsync<JsonElement>();
            delays.Add(body.GetProperty("delayMs").GetInt64());
        }
        var overflow = await client.PostAsJsonAsync("/api/rate-limit/evaluate",
            new { requestId = "q5", clientId = "queue-test" });

        // The first request finds an idle bucket and leaves at once; each later
        // one waits ~100 ms longer, minus the few ms that passed between calls.
        Assert.Equal(0, delays[0]);
        for (var i = 1; i < delays.Count; i++)
            Assert.InRange(delays[i], i * 100 - 60, i * 100);
        Assert.Equal(HttpStatusCode.TooManyRequests, overflow.StatusCode);
    }
}
