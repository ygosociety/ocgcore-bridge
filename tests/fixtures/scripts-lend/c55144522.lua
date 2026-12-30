--Goldens lentEffects: effects that lend others, and all of them end at once; which way by your LP.
--Modes 3 and 4 end them with the second activation, which first tells how many the monster has.
local s,id=GetID()
function s.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(EFFECT_TYPE_ACTIVATE)
	e1:SetCode(EVENT_FREE_CHAIN)
	e1:SetCost(s.cost)
	e1:SetOperation(s.operation)
	c:RegisterEffect(e1)
end
--`n` effects that each lend one to every card of `loc`, theirs and the lent ones with this reset and
--property. With `tc` they are effects of that monster, else of the player.
local function lend(e,tp,n,loc,reset,property,tc)
	for i=1,n do
		local e1=Effect.CreateEffect(e:GetHandler())
		e1:SetType(EFFECT_TYPE_SINGLE)
		e1:SetCode(id)
		e1:SetProperty(EFFECT_FLAG_CANNOT_DISABLE|property)
		if reset then e1:SetReset(reset) end
		local e2=Effect.CreateEffect(tc or e:GetHandler())
		e2:SetType(EFFECT_TYPE_FIELD+EFFECT_TYPE_GRANT)
		e2:SetProperty(property)
		e2:SetTargetRange(loc,0)
		e2:SetLabelObject(e1)
		if reset then e2:SetReset(reset) end
		if tc then
			e2:SetRange(LOCATION_MZONE)
			tc:RegisterEffect(e2,true)
		else
			Duel.RegisterEffect(e2,tp)
		end
	end
end
function s.cost(e,tp,eg,ep,ev,re,r,rp,chk)
	if chk==0 then return true end
	if Duel.GetLP(tp)==5000 then lend(e,tp,6,LOCATION_DECK,nil,EFFECT_FLAG_OATH) end
end
function s.operation(e,tp,eg,ep,ev,re,r,rp)
	local mode=Duel.GetLP(tp)/1000
	local tc=Duel.GetFieldGroup(tp,LOCATION_MZONE,0):GetFirst()
	if mode==1 then
		lend(e,tp,6,LOCATION_DECK,RESET_PHASE|PHASE_END,0)
	elseif mode==2 then
		lend(e,tp,6,LOCATION_DECK,RESET_CHAIN,0)
	elseif not Duel.HasFlagEffect(tp,id) then
		Duel.RegisterFlagEffect(tp,id,0,0,1)
		if mode==3 then
			lend(e,tp,24,LOCATION_MZONE,RESET_EVENT|RESETS_STANDARD,0,tc)
		else
			lend(e,tp,24,LOCATION_MZONE,nil,EFFECT_FLAG_COPY_INHERIT,tc)
		end
	else
		Duel.Hint(HINT_NUMBER,tp,#{tc:IsHasEffect(id)})
		if mode==3 then
			Duel.ChangePosition(tc,POS_FACEDOWN_DEFENSE)
		else
			tc:ReplaceEffect(2460565,RESET_EVENT|RESETS_STANDARD)
		end
	end
end
