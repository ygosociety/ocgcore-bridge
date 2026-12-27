-- Test card: send monsters you control whose total Level is 8 to the Graveyard.
function c900001.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(0x40) -- EFFECT_TYPE_IGNITION
	e1:SetRange(0x4) -- LOCATION_MZONE
	e1:SetOperation(c900001.operation)
	c:RegisterEffect(e1)
end
function c900001.operation(e,tp,eg,ep,ev,re,r,rp)
	local g=Duel.GetMatchingGroup(function(c) return c~=e:GetHandler() end,tp,0x4,0,nil)
	local sg=g:SelectWithSumEqual(tp,Card.GetLevel,8,1,3)
	Duel.SendtoGrave(sg,0x40)
end
