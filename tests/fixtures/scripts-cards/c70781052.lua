-- For the golden test forkCardsEffects: it applies an effect to the first card in the other hand, and
-- gives the other player control of a face-down monster.
local s,id=GetID()
function s.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(EFFECT_TYPE_IGNITION)
	e1:SetRange(LOCATION_MZONE)
	e1:SetOperation(s.operation)
	c:RegisterEffect(e1)
end
function s.operation(e,tp)
	local e1=Effect.CreateEffect(e:GetHandler())
	e1:SetType(EFFECT_TYPE_SINGLE)
	e1:SetCode(EFFECT_CANNOT_TRIGGER)
	e1:SetReset(RESET_EVENT|RESETS_STANDARD|RESET_PHASE|PHASE_END)
	Duel.GetFieldGroup(tp,0,LOCATION_HAND):Filter(function(c) return c:GetSequence()==0 end,nil):GetFirst():RegisterEffect(e1)
	Duel.GetControl(Duel.GetMatchingGroup(Card.IsFacedown,tp,LOCATION_MZONE,0,nil),1-tp)
end
