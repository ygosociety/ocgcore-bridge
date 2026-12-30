--Golden forkDecksPrompts: a card with an effect that is activated in the Deck.
local s=GetID()
function s.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(EFFECT_TYPE_IGNITION)
	e1:SetRange(LOCATION_DECK)
	c:RegisterEffect(e1)
end
