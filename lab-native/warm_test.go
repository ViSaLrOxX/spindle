package main

import (
	"testing"
	"time"

	"modernc.org/quickjs"
)

func median(d []time.Duration) time.Duration {
	for i := 1; i < len(d); i++ {
		for j := i; j > 0 && d[j] < d[j-1]; j-- {
			d[j], d[j-1] = d[j-1], d[j]
		}
	}
	return d[len(d)/2]
}

func TestWarmPageCost(t *testing.T) {
	dom, err := bundle.ReadFile("gen/dom.qbc")
	if err != nil {
		t.Fatal(err)
	}
	page, err := bundle.ReadFile("pages/list-render.html")
	if err != nil {
		t.Fatal(err)
	}
	ready := func(vm *quickjs.VM) error {
		if _, err := vm.EvalBytecode(dom); err != nil {
			return err
		}
		value, err := vm.EvalValue(shim, quickjs.EvalGlobal)
		if err != nil {
			return err
		}
		value.Free()
		return nil
	}
	var cold []time.Duration
	for i := 0; i < 15; i++ {
		start := time.Now()
		vm, err := quickjs.NewVM()
		if err != nil {
			t.Fatal(err)
		}
		if err := ready(vm); err != nil {
			t.Fatal(err)
		}
		cold = append(cold, time.Since(start))
		vm.Close()
	}
	t.Logf("fresh VM plus DOM bytecode: %v", median(cold))
	var run []time.Duration
	for i := 0; i < 15; i++ {
		vm, err := quickjs.NewVM()
		if err != nil {
			t.Fatal(err)
		}
		if err := ready(vm); err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		if _, err := vm.Call("__boot", string(page), origin, "/pages/list-render.html"); err != nil {
			t.Fatal(err)
		}
		if _, err := vm.EvalValue("document.querySelector('#count').textContent", quickjs.EvalGlobal); err != nil {
			t.Fatal(err)
		}
		run = append(run, time.Since(start))
		vm.Close()
	}
	t.Logf("document boot plus one query on a ready VM: %v", median(run))
}
