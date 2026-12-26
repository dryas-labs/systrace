// SPDX-License-Identifier: Apache-2.0
package RelationExamples {
    port def SignalPort;
    part def LampContext {
        part switch { port signal : SignalPort; }
        part lamp { port signal : ~SignalPort; }
        interface command connect switch.signal to lamp.signal;
    }
    part def InterfaceContext {
        part source { port output : SignalPort; }
        part destination { port input : ~SignalPort; }
        interface link connect source.output to destination.input;
    }
    action Transfer {
        action produce { out value : ScalarValues::Integer; }
        succession flow delivered from produce.value to consume.value;
        action consume { in value : ScalarValues::Integer; }
    }
    state Controller {
        entry; then idle;
        state idle;
        state running;
        transition begin first idle then running;
    }
}
