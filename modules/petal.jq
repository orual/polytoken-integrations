# Petal's account order matters. Replace only the generated model list in
# place, leaving other account fields and the rest of the document alone.
$static.accounts[0] as $account
| if $account.name != "polytoken" or $account.models[0].id != "polytoken/default" then
    error("Invalid Polytoken catalogue")
  elif ($dynamic.accounts // [] | type) != "array" then
    error("Petal accounts must be an array")
  elif any($dynamic.accounts[]?; .name == $account.name) then
    $dynamic | (.accounts[] | select(.name == $account.name) | .models) = $account.models
  else
    $dynamic | .accounts = ((.accounts // []) + [$account])
  end
