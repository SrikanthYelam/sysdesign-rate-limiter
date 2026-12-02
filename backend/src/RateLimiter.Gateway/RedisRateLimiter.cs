using System.Text.Json;
using StackExchange.Redis;

namespace RateLimiter.Gateway;

/// <summary>
/// Same shape as the front end's LimiterConfig. Each algorithm uses its own
/// subset of the fields; <see cref="Validate"/> checks that subset.
/// </summary>
public sealed record LimiterConfig(
    string Algorithm,
    int? Capacity = null,
    double? RefillRate = null,
    double? LeakRate = null,
    double? WindowSec = null,
    int? MaxRequests = null)
{
    /// <summary>Returns an error message, or null when the config is usable.</summary>
    public string? Validate() => Algorithm switch
    {
        "token-bucket" when Capacity > 0 && RefillRate > 0 => null,
        "leaky-bucket" when Capacity > 0 && LeakRate > 0 => null,
        "fixed-window" or "sliding-window-log" when WindowSec > 0 && MaxRequests > 0 => null,
        "token-bucket" => "token-bucket needs capacity and refillRate greater than 0.",
        "leaky-bucket" => "leaky-bucket needs capacity and leakRate greater than 0.",
        "fixed-window" or "sliding-window-log" => $"{Algorithm} needs windowSec and maxRequests greater than 0.",
        _ => $"Unknown algorithm '{Algorithm}'.",
    };
}

/// <param name="DelayMs">Leaky Bucket only: how long an accepted request waits for its slot.</param>
public sealed record RateLimitResult(bool Allowed, long Remaining, long RetryAfterMs, long DelayMs);

/// <summary>
/// Rate limiter whose state lives in Redis, so every gateway instance shares
/// one limit. Each decision is a single Lua script, which Redis executes
/// atomically: two instances can never both take the last slot.
/// </summary>
public sealed class RedisRateLimiter(IConnectionMultiplexer redis, IConfiguration configuration)
{
    /// <summary>Active config is stored in Redis so a change reaches every instance.</summary>
    private const string ConfigKey = "rl:config";

    private static readonly string TokenBucketScript = LoadScript("TokenBucket.lua");
    private static readonly string LeakyBucketScript = LoadScript("LeakyBucket.lua");
    private static readonly string FixedWindowScript = LoadScript("FixedWindow.lua");
    private static readonly string SlidingWindowLogScript = LoadScript("SlidingWindowLog.lua");

    private readonly LimiterConfig _defaults = new(
        "token-bucket",
        Capacity: configuration.GetValue("RateLimit:Capacity", 10),
        RefillRate: configuration.GetValue("RateLimit:RefillRate", 5.0));

    public Task SetConfigAsync(LimiterConfig config) =>
        redis.GetDatabase().StringSetAsync(ConfigKey, JsonSerializer.Serialize(config));

    public async Task<RateLimitResult> EvaluateAsync(string clientId)
    {
        var db = redis.GetDatabase();
        var config = await GetConfigAsync(db);

        // The {hash tag} keeps all of a client's keys on one Redis Cluster slot.
        // StackExchange.Redis sends EVALSHA after the first call and resends
        // the script automatically if Redis replies NOSCRIPT.
        var (script, key, args) = config.Algorithm switch
        {
            "token-bucket" => (TokenBucketScript, $"rl:tb:{{{clientId}}}",
                new RedisValue[] { config.Capacity!.Value, config.RefillRate!.Value, 1 }),
            "leaky-bucket" => (LeakyBucketScript, $"rl:lb:{{{clientId}}}",
                new RedisValue[] { config.Capacity!.Value, config.LeakRate!.Value }),
            "fixed-window" => (FixedWindowScript, $"rl:fw:{{{clientId}}}",
                new RedisValue[] { config.WindowSec!.Value * 1000, config.MaxRequests!.Value }),
            "sliding-window-log" => (SlidingWindowLogScript, $"rl:sw:{{{clientId}}}",
                new RedisValue[] { config.WindowSec!.Value * 1000, config.MaxRequests!.Value, Guid.NewGuid().ToString("N") }),
            _ => throw new InvalidOperationException($"Unknown algorithm '{config.Algorithm}'."),
        };

        var result = (RedisResult[])(await db.ScriptEvaluateAsync(script, [(RedisKey)key], args))!;
        return new RateLimitResult(
            (int)result[0] == 1,
            (long)result[1],
            (long)result[2],
            result.Length > 3 ? (long)result[3] : 0);
    }

    private async Task<LimiterConfig> GetConfigAsync(IDatabase db)
    {
        var json = await db.StringGetAsync(ConfigKey);
        return json.IsNull ? _defaults : JsonSerializer.Deserialize<LimiterConfig>(json.ToString())!;
    }

    private static string LoadScript(string name)
    {
        // Embedded from /backend-reference (see the .csproj).
        using var stream = typeof(RedisRateLimiter).Assembly.GetManifestResourceStream(name)!;
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    }
}
