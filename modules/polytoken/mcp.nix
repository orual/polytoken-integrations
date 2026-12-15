{
  lib,
  pkgs,
}: name: server: let
  source = "programs.mcp.servers.${name}";
  transport =
    if server.command != null
    then "stdio"
    else "http";
  validVariable = key: builtins.match "[A-Za-z_][A-Za-z0-9_]*" key != null;

  # Polytoken expands dollars in every string, including $(commands) when
  # enabled. Only Home Manager's explicit environment references should expand.
  literal = value: lib.replaceStrings ["$"] ["$$"] value;
  translate = field: value:
    lib.concatMapStrings (part:
      if builtins.isList part
      then "\${${builtins.head part}}"
      else if lib.hasInfix "{env:" part || lib.hasInfix "{file:" part
      then throw "${source}.${field}: use {env:NAME} or a file-backed stdio env entry"
      else literal part)
    (builtins.split "[{]env:([A-Za-z_][A-Za-z0-9_]*)[}]" value);
  wrapped = lib.hm.mcp.wrapEnvFilesCommand {inherit pkgs name;} server;
in
  if builtins.match "[A-Za-z0-9-][A-Za-z0-9_-]*" name == null || lib.hasInfix "__" name
  then throw "${source}: invalid Polytoken MCP name; use letters, digits, hyphens and single non-leading underscores"
  else if (server.type or transport) != transport
  then throw "${source}: Polytoken requires type ${transport} for this server"
  else if transport == "http"
  then {
    inherit transport;
    url = literal server.url;
    headers = lib.mapAttrs (key: translate "headers.${key}") server.headers;
  }
  else if !builtins.all validVariable (builtins.attrNames server.env)
  then throw "${source}.env: expected shell variable names"
  else {
    inherit transport;
    command = literal (toString wrapped.command);
    args = map literal wrapped.args;
    env = lib.mapAttrs (key: translate "env.${key}") wrapped.env;
  }
