-- A monster for the golden test forkDecksPrompts: player 0 controls it while Kuriboh is on the field.
local s,id=GetID()
function s.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(EFFECT_TYPE_SINGLE)
	e1:SetProperty(EFFECT_FLAG_CANNOT_DISABLE+EFFECT_FLAG_SINGLE_RANGE)
	e1:SetRange(LOCATION_MZONE)
	e1:SetCode(EFFECT_SET_CONTROL)
	e1:SetValue(0)
	e1:SetCondition(s.condition)
	c:RegisterEffect(e1)
end
function s.condition(e)
	return Duel.IsExistingMatchingCard(Card.IsCode,0,LOCATION_MZONE,LOCATION_MZONE,1,nil,40640057)
end
