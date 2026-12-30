-- For the golden test forkCardsEffects: a Trap that sends the cards just Set to the Graveyard.
local s,id=GetID()
function s.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(EFFECT_TYPE_ACTIVATE)
	e1:SetCode(EVENT_SSET)
	e1:SetOperation(function(e,tp,eg) Duel.SendtoGrave(eg,REASON_EFFECT) end)
	c:RegisterEffect(e1)
end
