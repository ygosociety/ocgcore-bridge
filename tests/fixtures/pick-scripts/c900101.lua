-- Test card: send 1 or 2 other monsters you control to the Graveyard.
function c900101.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(0x40) -- EFFECT_TYPE_IGNITION
	e1:SetRange(0x4) -- LOCATION_MZONE
	e1:SetOperation(c900101.operation)
	c:RegisterEffect(e1)
end
function c900101.operation(e,tp,eg,ep,ev,re,r,rp)
	local g=Duel.SelectMatchingCard(tp,function(c) return c~=e:GetHandler() end,tp,0x4,0,1,2,nil)
	Duel.SendtoGrave(g,0x40)
end
