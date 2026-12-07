{
  description = "pi-durable-bot (Pots): durable personal AI coworker in your chat apps";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAllSystems = f:
        nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      manifest = builtins.fromJSON (builtins.readFile ./package.json);
    in
    {
      packages = forAllSystems (pkgs: {
        default = pkgs.buildNpmPackage {
          pname = manifest.name;
          version = manifest.version;
          src = self;
          nodejs = pkgs.nodejs_24;
          npmDepsHash = "sha256-tfkMrVEkM1LhV2UQaSA7rp2VtCoo3dNS1dTiGAKHYLg=";
          npmBuildScript = "build";

          meta = {
            description = manifest.description;
            homepage = manifest.homepage;
            license = with pkgs.lib.licenses; [ mit mpl20 ];
            mainProgram = "pots";
            platforms = systems;
          };
        };
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [
            nodejs_24
            prefetch-npm-deps
          ];
        };
      });
    };
}
