-- For the golden test forkCardsEffects: an effect in the hand that the engine notes when a card is Set.
local s,id=GetID()
function s.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(EFFECT_TYPE_FIELD+EFFECT_TYPE_QUICK_O)
	e1:SetProperty(EFFECT_FLAG_DELAY)
	e1:SetCode(EVENT_SSET)
	e1:SetRange(LOCATION_HAND)
	e1:SetOperation(function() end)
	c:RegisterEffect(e1)
end
