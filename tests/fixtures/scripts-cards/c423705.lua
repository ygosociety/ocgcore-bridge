-- For the golden test forkCardsEffects, in the place of Gemini Imps: a Quick Effect in the hand, once per turn.
local s,id=GetID()
function s.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(EFFECT_TYPE_QUICK_O)
	e1:SetCode(EVENT_FREE_CHAIN)
	e1:SetRange(LOCATION_HAND)
	e1:SetCountLimit(1)
	e1:SetOperation(function() end)
	c:RegisterEffect(e1)
end
