--Golden rewindScripts: the token's script, read when the token is made. How often it was read counts.
local s=GetID()
times_read=(times_read or 0)+1
function s.strength() return 1000+times_read end
