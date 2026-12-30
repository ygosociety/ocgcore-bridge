-- For the golden test forkCardsEffects: Quick Effects in the hand that ask the card about its place.
local s,id=GetID()
function s.initial_effect(c)
	for i,condition in ipairs{s.drawn,s.turn,s.newest} do
		local e1=Effect.CreateEffect(c)
		e1:SetDescription(i)
		e1:SetType(EFFECT_TYPE_QUICK_O)
		e1:SetCode(EVENT_FREE_CHAIN)
		e1:SetRange(LOCATION_HAND)
		e1:SetCondition(condition)
		e1:SetOperation(function() end)
		c:RegisterEffect(e1)
	end
end
function s.drawn(e) return e:GetHandler():IsPreviousLocation(LOCATION_DECK) end
function s.turn(e) return e:GetHandler():GetTurnID()==2 end
function s.newest(e,tp)
	local fid=e:GetHandler():GetFieldID()
	return not Duel.IsExistingMatchingCard(function(c) return c:GetFieldID()>fid end,tp,LOCATION_DECK,0,1,nil)
end
