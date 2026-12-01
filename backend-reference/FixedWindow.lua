--[[
  Atomic Fixed Window Counter for Redis.

  Windows are aligned to the clock (floor(now / window)). The current window's
  start and count live in one hash, so the key name stays fixed and the script
  works unchanged on Redis Cluster (no key computed inside the script).

  KEYS[1]  key, e.g. "rl:fw:{client-id}" (hash with fields `start`, `count`)
  ARGV[1]  window_ms  (window length in milliseconds)
  ARGV[2]  limit      (max requests per window)

  Returns: { allowed (1|0), remaining, retry_after_ms }
]]

local key       = KEYS[1]
local window_ms = tonumber(ARGV[1])
local limit     = tonumber(ARGV[2])

local t      = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local window_start = math.floor(now_ms / window_ms) * window_ms
local window_end   = window_start + window_ms

-- A counter from an earlier window counts as zero: the window has rolled over.
local state = redis.call('HMGET', key, 'start', 'count')
local count = 0
if tonumber(state[1]) == window_start then
  count = tonumber(state[2])
end

if count >= limit then
  return { 0, 0, window_end - now_ms }
end

count = count + 1
redis.call('HSET', key, 'start', window_start, 'count', count)
redis.call('PEXPIREAT', key, window_end)

return { 1, limit - count, 0 }
