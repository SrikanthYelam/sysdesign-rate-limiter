--[[
  Atomic Sliding Window Log for Redis.

  A sorted set holds one entry per accepted request, scored by its timestamp.
  Each call evicts entries older than the window, counts what's left, and
  records the new request only if the count is below the limit.

  KEYS[1]  key, e.g. "rl:sw:{client-id}" (sorted set)
  ARGV[1]  window_ms  (window length in milliseconds)
  ARGV[2]  limit      (max requests in any window)
  ARGV[3]  member     (unique id for this request, so entries never collide)

  Returns: { allowed (1|0), remaining, retry_after_ms }
]]

local key       = KEYS[1]
local window_ms = tonumber(ARGV[1])
local limit     = tonumber(ARGV[2])
local member    = ARGV[3]

local t      = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

redis.call('ZREMRANGEBYSCORE', key, '-inf', now_ms - window_ms)
local count = redis.call('ZCARD', key)

if count >= limit then
  -- The oldest entry has to age out before another request fits.
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  return { 0, 0, tonumber(oldest[2]) + window_ms - now_ms }
end

redis.call('ZADD', key, now_ms, member)
redis.call('PEXPIRE', key, window_ms)

return { 1, limit - count - 1, 0 }
