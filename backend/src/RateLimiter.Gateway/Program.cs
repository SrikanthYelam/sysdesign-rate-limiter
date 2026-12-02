using System.Globalization;
using RateLimiter.Gateway;
using StackExchange.Redis;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddSingleton<IConnectionMultiplexer>(sp =>
{
    var options = ConfigurationOptions.Parse(
        sp.GetRequiredService<IConfiguration>()["Redis:ConnectionString"] ?? "localhost:6379");
    options.AbortOnConnectFail = false; // keep retrying if Redis starts after the gateway
    return ConnectionMultiplexer.Connect(options);
});
builder.Services.AddSingleton<RedisRateLimiter>();

var app = builder.Build();

// Connect at startup, not on the first request: otherwise a burst arriving at a
// fresh instance blocks thread-pool threads on the connect and Redis calls time out.
app.Services.GetRequiredService<IConnectionMultiplexer>();

// Tells you which replica answered, so load balancing across instances is visible.
var instanceId = Guid.NewGuid().ToString("N")[..8];
app.Use(async (context, next) =>
{
    context.Response.Headers["X-Instance"] = instanceId;
    await next();
});

app.MapPut("/api/rate-limit/config", async (LimiterConfig config, RedisRateLimiter limiter) =>
{
    if (config.Validate() is { } error)
        return Results.BadRequest(new { error });

    await limiter.SetConfigAsync(config);
    return Results.NoContent();
});

app.MapPost("/api/rate-limit/evaluate", async (EvaluateRequest request, RedisRateLimiter limiter, HttpResponse response) =>
{
    var result = await limiter.EvaluateAsync(string.IsNullOrEmpty(request.ClientId) ? "anonymous" : request.ClientId);
    // delayMs > 0 only for the Leaky Bucket: the request is queued and may
    // proceed after that long. See the README for why the caller waits.
    if (result.Allowed)
        return Results.Ok(new { remaining = result.Remaining, delayMs = result.DelayMs });

    response.Headers.RetryAfter = Math.Ceiling(result.RetryAfterMs / 1000.0).ToString(CultureInfo.InvariantCulture);
    return Results.StatusCode(StatusCodes.Status429TooManyRequests);
});

app.Run();

public sealed record EvaluateRequest(string? RequestId, string? ClientId);

public partial class Program; // exposes Program to WebApplicationFactory in the tests
