--Golden defaultOrder: one choice, which one by your LP; each card taken is told by its code and its
--number in the duel (two hints). Modes 14 and 15 sort a whole Deck and tell it from the top.
local s,id=GetID()
function s.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(EFFECT_TYPE_ACTIVATE)
	e1:SetCode(EVENT_FREE_CHAIN)
	e1:SetOperation(s.operation)
	c:RegisterEffect(e1)
end
local places={
	{LOCATION_DECK,0},{0,LOCATION_DECK},{LOCATION_HAND,0},{0,LOCATION_HAND},{LOCATION_EXTRA,0},{0,LOCATION_EXTRA},{LOCATION_DECK|LOCATION_GRAVE,0}
}
function s.operation(e,tp,eg,ep,ev,re,r,rp)
	local mode=Duel.GetLP(tp)/1000
	local g
	if mode>=14 then
		local p=mode==14 and tp or 1-tp
		local n=Duel.GetFieldGroupCount(p,LOCATION_DECK,0)
		if mode==14 then Duel.SortDeckbottom(tp,p,n) else Duel.SortDecktop(tp,p,n) end
		for i=0,n-1 do
			local tc=Duel.GetFieldCard(p,LOCATION_DECK,n-1-i)
			Duel.Hint(HINT_NUMBER,tp,tc:GetCode())
			Duel.Hint(HINT_NUMBER,tp,tc:GetCardID())
		end
		return
	end
	if mode<=7 then
		g=Duel.SelectMatchingCard(tp,aux.TRUE,tp,places[mode][1],places[mode][2],2,2,nil)
	else
		local loc=mode%2==0 and LOCATION_DECK or LOCATION_HAND
		local all=Duel.GetMatchingGroup(Card.HasLevel,tp,loc,0,nil)
		if mode<=9 then
			g=Group.CreateGroup()
			while #g<2 do g:AddCard((all-g):SelectUnselect(g,tp,false,false,2,2)) end
		elseif mode<=11 then
			g=all:SelectWithSumEqual(tp,Card.GetLevel,8,1,99)
		else
			g=all:SelectWithSumGreater(tp,Card.GetLevel,9)
		end
	end
	for tc in g:Iter() do
		Duel.Hint(HINT_NUMBER,tp,tc:GetCode())
		Duel.Hint(HINT_NUMBER,tp,tc:GetCardID())
	end
end
