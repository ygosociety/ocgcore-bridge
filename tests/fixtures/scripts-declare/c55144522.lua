--Golden declareName: the name of a monster in your Deck, listed in the order of the Deck.
local s,id=GetID()
function s.initial_effect(c)
	local e1=Effect.CreateEffect(c)
	e1:SetType(EFFECT_TYPE_ACTIVATE)
	e1:SetCode(EVENT_FREE_CHAIN)
	e1:SetTarget(s.target)
	c:RegisterEffect(e1)
end
function s.target(e,tp,eg,ep,ev,re,r,rp,chk)
	if chk==0 then return true end
	local filter={}
	for tc in Duel.GetMatchingGroup(Card.IsMonster,tp,LOCATION_DECK,0,nil):Iter() do
		table.insert(filter,tc:GetCode())
		table.insert(filter,OPCODE_ISCODE)
		if #filter>2 then table.insert(filter,OPCODE_OR) end
	end
	Duel.AnnounceCard(tp,filter)
end
