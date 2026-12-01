--[[
  Queueing Leaky Bucket for Redis (virtual scheduling).

  Instead of storing the queue itself, store the time at which the next
  request may leave (`next`). Each accepted request takes the next free
  departure slot, so requests leave in arrival order, exactly one every
  1 / leak_rate seconds. The number of requests waiting is the number of
  slots between now and `next`, which bounds the queue without keeping a list.

  KEYS[1]  key, e.g. "rl:lb:{client-id}" (hash with field `next`)
  ARGV[1]  capacity   (max requests waiting, integer)
  ARGV[2]  leak_rate  (requests per second, may be fractional)

  Returns: { accepted (1|0), free_slots, retry_after_ms, delay_ms }
    delay_ms: how long an accepted request waits for its departure slot.
]]

local key       = KEYS[1]
local capacity  = tonumber(ARGV[1])
local leak_rate = tonumber(ARGV[2])
local interval  = 1000 / leak_rate

local t      = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

-- An idle bucket doesn't bank departures: the next slot is never in the past,
-- otherwise a burst after a quiet period would leave all at once.
local next_ms = math.max(tonumber(redis.call('HGET', key, 'next')) or now_ms, now_ms)
local backlog = next_ms - now_ms

-- Requests in the bucket = slots that haven't fully drained. A request keeps
-- its slot for one whole interval after it leaves (the same rule as NGINX
-- limit_req), so a burst admits exactly `capacity` however it's spread out.
-- The epsilon keeps floating-point error from adding a phantom slot.
local waiting = math.ceil(backlog / interval - 1e-9)
if waiting >= capacity then
  -- A slot frees up once the backlog drains to `capacity - 1` slots.
  local retry_after_ms = math.ceil(backlog - (capacity - 1) * interval)
  return { 0, 0, retry_after_ms, 0 }
end

redis.call('HSET', key, 'next', next_ms + interval)
redis.call('PEXPIRE', key, math.ceil(backlog + interval) + 1000)

return { 1, capacity - waiting - 1, 0, math.floor(backlog) }
