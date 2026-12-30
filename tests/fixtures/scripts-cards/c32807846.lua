-- For the golden test forkCardsEffects: a Spell that ties the other player's Set card to its effect
-- without a target.
local s,id=GetID()
function s.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(EFFECT_TYPE_ACTIVATE)
	e1:SetCode(EVENT_FREE_CHAIN)
	e1:SetTarget(function(e,tp,eg,ep,ev,re,r,rp,chk)
		local tc=Duel.GetFieldCard(1-tp,LOCATION_SZONE,2)
		if chk==0 then return tc~=nil end
		tc:CreateEffectRelation(e)
	end)
	e1:SetOperation(function() end)
	c:RegisterEffect(e1)
end
