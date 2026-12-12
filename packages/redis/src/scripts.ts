export const TOMBSTONE = "-";

export const STAGE = `
local added = 0
for i = 2, #ARGV, 2 do
  added = added + redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1])
end
redis.call('PEXPIRE', KEYS[1], ARGV[1])
return added
`;

export const COMMIT = `
local state, index, stage = KEYS[1], KEYS[2], KEYS[3]
local transaction, claimed, expected = ARGV[1], ARGV[2], tonumber(ARGV[3])
local replace, ttl, text = ARGV[4] == '1', tonumber(ARGV[5]), ARGV[6]
local stored = redis.call('HMGET', state, 'version', 'tx')
if stored[2] == transaction then
  return 'ok'
end
if (stored[1] or '0') ~= claimed then
  return 'conflict'
end
if redis.call('HLEN', stage) ~= expected then
  return 'stage-lost'
end
local staged = redis.call('HGETALL', stage)
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
if replace then
  for _, key in ipairs(redis.call('ZRANGE', index, 0, -1)) do
    if redis.call('HEXISTS', stage, key) == 0 then
      redis.call('UNLINK', key)
    end
  end
  redis.call('DEL', index)
else
  redis.call('ZREMRANGEBYSCORE', index, '-inf', now)
end
for i = 1, #staged, 2 do
  if staged[i + 1] == '${TOMBSTONE}' then
    redis.call('UNLINK', staged[i])
    redis.call('ZREM', index, staged[i])
  elseif ttl then
    redis.call('SET', staged[i], staged[i + 1], 'PX', ttl)
    redis.call('ZADD', index, now + ttl, staged[i])
  else
    redis.call('SET', staged[i], staged[i + 1])
    redis.call('ZADD', index, '+inf', staged[i])
  end
end
redis.call('HSET', state, 'version', claimed + 1, 'state', text, 'tx', transaction)
redis.call('UNLINK', stage)
return 'ok'
`;
