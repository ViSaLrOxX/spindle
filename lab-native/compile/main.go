package main

import (
	"log"
	"os"

	"modernc.org/quickjs"
)

func main() {
	if len(os.Args) != 3 {
		log.Fatal("usage: compile SOURCE OUTPUT")
	}
	source, err := os.ReadFile(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	vm, err := quickjs.NewVM()
	if err != nil {
		log.Fatal(err)
	}
	defer vm.Close()
	code, err := vm.Compile(string(source), quickjs.EvalGlobal)
	if err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile(os.Args[2], code, 0o644); err != nil {
		log.Fatal(err)
	}
}
