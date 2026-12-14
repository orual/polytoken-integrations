# Keep the greater occurrence count from either list, with manual entries first.
def merge_arrays($manual; $declared):
  reduce range(0; $declared | length) as $i ($manual;
    $declared[$i] as $item
    | ([.[] | select(. == $item)] | length) as $have
    | ([$declared[:($i + 1)][] | select(. == $item)] | length) as $want
    | if $have < $want then . + [$item] else . end);

def merge_settings($manual; $declared):
  if ($manual | type) == "object" and ($declared | type) == "object" then
    reduce ($declared | keys_unsorted[]) as $key ($manual;
      .[$key] = merge_settings(.[$key]; $declared[$key]))
  elif ($manual | type) == "array" and ($declared | type) == "array" then
    merge_arrays($manual; $declared)
  else
    $declared
  end;

if ($dynamic | type) != "object" or ($static | type) != "object" then
  error("Polytoken settings must be a mapping")
else
  # MCP arguments are a command line, not a collection. Keeping stale
  # positional arguments can silently change which server a bridge forwards.
  reduce (($static.mcp_servers // {}) | keys_unsorted[]) as $server
    (merge_settings($dynamic; $static);
      if ($static.mcp_servers[$server].args | type) == "array" then
        .mcp_servers[$server].args = $static.mcp_servers[$server].args
      else . end)
end
