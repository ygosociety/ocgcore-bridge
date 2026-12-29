--Golden rewindScripts: Pot of Greed takes 300 MB.
local s=GetID()
function s.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(EFFECT_TYPE_ACTIVATE)
	e1:SetCode(EVENT_FREE_CHAIN)
	e1:SetOperation(s.activate)
	c:RegisterEffect(e1)
end
function s.activate(e,tp)
	hoard={}
	for i=1,300 do hoard[i]=string.rep(string.char(i%256),1024*1024) end
	Duel.Recover(tp,#hoard,REASON_EFFECT)
end
